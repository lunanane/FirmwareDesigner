#!/usr/bin/env python3
"""Run an HXP voice plugin under Unicorn (Cortex-M7) the way the Hermod firmware would.

    py -3 tools/hermod_plugtest.py <file.HXP> [--note 48] [--velocity 1.0] [--hold 0.4] [--samples 48000]
                                   [--param IDX=VALUE ...] [--wav out.wav] [--count 1024] [--json]
                                   [--legato-at SEC --legato-note N] [--pitch-at SEC --pitch N]
                                   [--block 48|random] [--seed S]

A cross-check for the firmware loader, written independently of it:
  1. parses the ELF32 relocatable object and lays its SHF_ALLOC sections out: code and read-only data in a fake
     flash window, .data / .bss in a fake RAM window, each section at its own sh_addralign
  2. builds (once, cached in build/hermod/_plugtest/) a tiny ARM image with the real newlib single-precision libm at
     fixed addresses and resolves the plugin's undefined symbols against it (the stand-in for the firmware's exports)
  3. applies the REL relocations (ABS32, REL32, THM_CALL, THM_JUMP24/11/8, THM_MOVW_ABS_NC, THM_MOVT_ABS, NONE, V4BX,
     TARGET1); any other type, a .init_array or an unresolved symbol is an error
  4. reads hxp_plugin, calls init, set_param (every param to its default, then --param overrides), note_on and
     render in blocks of 48 (HXP_MAX_BLOCK); note_off after --hold seconds; writes the mono float32 WAV (48 kHz)
  5. reports instructions per sample (a code hook over the first --count samples, note held)
  6. checks the state block the way the firmware hands it out (8-byte aligned, all zero before init) and that
     render never writes past its n samples (canary words behind the buffer)

Extra events: --legato-at SEC (a second note_on with legato=1 and --legato-note), --pitch-at SEC (set_pitch --pitch).
--block random renders blocks of random size 1..48 (seeded by --seed, events land on exact sample positions).

Exit status 0 when everything ran. With --json the last stdout line is a JSON summary.
"""
import argparse, json, os, re, struct, subprocess, sys, tempfile

from unicorn import Uc, UC_ARCH_ARM, UC_MODE_THUMB, UC_MODE_MCLASS, UC_HOOK_CODE, UC_CTL_CPU_MODEL, UcError
from unicorn.arm_const import (UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3, UC_ARM_REG_SP,
                               UC_ARM_REG_LR, UC_ARM_REG_S0, UC_CPU_ARM_CORTEX_M7)

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ARM_BIN = os.path.join(os.environ.get('LOCALAPPDATA', ''), 'Programs', 'gcc-arm-none-eabi',
                       'gcc-arm-none-eabi-10.3-2021.10', 'bin')

FLASH_BASE = 0x08100000      # the plugin (what the firmware installs into flash)
LIBM_BASE = 0x08008000       # the stand-in for the firmware's export table
RAM_BASE = 0x20000000
LIBM_RAM = 0x20040000
PLUGIN_RAM = 0x20050000
STATE_ADDR = 0x20060000
STACK_TOP = 0x20080000
SENTINEL = 0x08000000        # return address: stop here
HXP_MAX_BLOCK = 48
RATE = 48000

EXPORTS = ['memcpy', 'memset', 'memmove', 'sinf', 'cosf', 'tanf', 'expf', 'logf', 'log2f', 'log10f', 'powf', 'sqrtf',
           'tanhf', 'floorf', 'ceilf', 'fmodf', 'atanf', 'atan2f', 'roundf', 'lrintf', 'fabsf', 'exp2f', 'asinf',
           'acosf', 'sinhf', 'coshf', 'truncf']

# ---------------------------------------------------------------- ELF


class Elf:
    def __init__(self, data):
        self.data = data
        if data[:4] != b'\x7fELF' or data[4] != 1 or data[5] != 1:
            raise SystemExit('not an ELF32 little-endian file')
        (self.type, self.machine, _v, self.entry, self.phoff, self.shoff, _f, _eh, self.phentsize, self.phnum,
         self.shentsize, self.shnum, self.shstrndx) = struct.unpack_from('<HHIIIIIHHHHHH', data, 16)
        if self.machine != 40:
            raise SystemExit('not an ARM ELF')
        self.secs = []
        for i in range(self.shnum):
            n, t, f, a, o, s, l, inf, al, es = struct.unpack_from('<IIIIIIIIII', data, self.shoff + i * self.shentsize)
            self.secs.append(dict(i=i, name_off=n, type=t, flags=f, addr=a, off=o, size=s, link=l, info=inf, align=al or 1, entsize=es))
        shstr = self.secs[self.shstrndx]
        for s in self.secs:
            s['name'] = self.cstr(shstr['off'] + s['name_off'])
        self.syms = []
        for s in self.secs:
            if s['type'] == 2:       # SYMTAB
                strs = self.secs[s['link']]
                for k in range(s['size'] // 16):
                    nm, val, sz, info, other, shndx = struct.unpack_from('<IIIBBH', data, s['off'] + k * 16)
                    self.syms.append(dict(name=self.cstr(strs['off'] + nm), value=val, size=sz, bind=info >> 4, type=info & 15, shndx=shndx))
                break

    def cstr(self, off):
        e = self.data.index(b'\0', off)
        return self.data[off:e].decode('latin1')

    def content(self, s):
        return bytes(self.data[s['off']:s['off'] + s['size']])

    def program_headers(self):
        for i in range(self.phnum):
            yield struct.unpack_from('<IIIIIIII', self.data, self.phoff + i * self.phentsize)   # type off vaddr paddr filesz memsz flags align


def align_up(x, a):
    return (x + a - 1) // a * a


# ---------------------------------------------------------------- the libm stand-in

LIBM_C = r'''
#include <math.h>
#include <string.h>
void* const hx_keep[] __attribute__((used)) = { %s };
void _start(void) { for (;;) {} }
'''
LIBM_LD = '''
MEMORY { FLASH (rx) : ORIGIN = 0x%08X, LENGTH = 256K  RAM (rwx) : ORIGIN = 0x%08X, LENGTH = 64K }
ENTRY(_start)
SECTIONS {
  .text : { *(.text*) *(.rodata*) *(.glue_7*) *(.vfp11_veneer) *(.v4_bx) *(.ARM.extab*) } > FLASH
  .ARM.exidx : { *(.ARM.exidx*) } > FLASH
  .data : { *(.data*) } > RAM
  .bss : { *(.bss*) *(COMMON) } > RAM
  /DISCARD/ : { *(.init*) *(.fini*) *(.preinit_array) *(.ctors) *(.dtors) *(.eh_frame*) *(.comment) }
}
'''


def tool(name):
    for cand in (os.path.join(ARM_BIN, 'arm-none-eabi-' + name), 'arm-none-eabi-' + name):
        if os.path.exists(cand) or os.path.exists(cand + '.exe'):
            return cand
    return 'arm-none-eabi-' + name


def build_libm():
    out = os.path.join(ROOT, 'build', 'hermod', '_plugtest')
    os.makedirs(out, exist_ok=True)
    elf = os.path.join(out, 'libm_host.elf')
    if os.path.exists(elf):
        return elf
    c = os.path.join(out, 'libm_host.c')
    ld = os.path.join(out, 'libm_host.ld')
    open(c, 'w').write(LIBM_C % ', '.join('(void*)%s' % e for e in EXPORTS))
    open(ld, 'w').write(LIBM_LD % (LIBM_BASE, LIBM_RAM))
    cmd = [tool('gcc'), '-mcpu=cortex-m7', '-mthumb', '-mfpu=fpv5-sp-d16', '-mfloat-abi=hard', '-O2', '-nostartfiles',
           '-specs=nosys.specs', '-Wl,-T,' + ld, c, '-o', elf, '-lm']
    env = dict(os.environ, PATH=ARM_BIN + os.pathsep + os.environ.get('PATH', ''))
    r = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if r.returncode:
        raise SystemExit('building the libm image failed:\n' + r.stdout + r.stderr)
    return elf


# ---------------------------------------------------------------- relocation

def sx(v, bits):
    v &= (1 << bits) - 1
    return v - (1 << bits) if v >> (bits - 1) else v


def enc_bl(hw1, hw2, x):
    """Rewrite the S/I1/I2/imm10/imm11 fields of a Thumb-2 BL / B.W for byte offset x."""
    s = (x >> 24) & 1
    i1 = (x >> 23) & 1
    i2 = (x >> 22) & 1
    j1 = (~i1 & 1) ^ s
    j2 = (~i2 & 1) ^ s
    hw1 = (hw1 & 0xF800) | (s << 10) | ((x >> 12) & 0x3FF)
    hw2 = (hw2 & 0xD000) | (j1 << 13) | (j2 << 11) | ((x >> 1) & 0x7FF)
    return hw1, hw2


def dec_bl(hw1, hw2):
    s = (hw1 >> 10) & 1
    j1 = (hw2 >> 13) & 1
    j2 = (hw2 >> 11) & 1
    i1 = (~(j1 ^ s)) & 1
    i2 = (~(j2 ^ s)) & 1
    return sx((s << 24) | (i1 << 23) | (i2 << 22) | ((hw1 & 0x3FF) << 12) | ((hw2 & 0x7FF) << 1), 25)


R_NAMES = {0: 'R_ARM_NONE', 2: 'R_ARM_ABS32', 3: 'R_ARM_REL32', 10: 'R_ARM_THM_CALL', 30: 'R_ARM_THM_JUMP24',
           102: 'R_ARM_THM_JUMP11', 103: 'R_ARM_THM_JUMP8', 47: 'R_ARM_THM_MOVW_ABS_NC', 48: 'R_ARM_THM_MOVT_ABS',
           40: 'R_ARM_V4BX', 38: 'R_ARM_TARGET1', 42: 'R_ARM_PREL31'}


class Loaded:
    pass


def load_plugin(elf, ext_syms):
    """Place sections, relocate. Returns (images {addr: bytearray}, symbol addr lookup, reloc type counts)."""
    placed = {}
    flash_end, ram_end = FLASH_BASE, PLUGIN_RAM
    bad = [s['name'] for s in elf.secs if s['name'] in ('.init_array', '.ctors', '.preinit_array') and s['size']]
    if bad:
        raise SystemExit('rejected: %s (static constructors)' % ', '.join(bad))
    for s in elf.secs:
        if not s['flags'] & 2 or s['type'] not in (1, 8) or s['size'] == 0:      # SHF_ALLOC, PROGBITS / NOBITS
            continue
        if s['flags'] & 1:                                                         # SHF_WRITE -> RAM
            ram_end = align_up(ram_end, s['align'])
            placed[s['i']] = ram_end
            ram_end += s['size']
        else:
            flash_end = align_up(flash_end, s['align'])
            placed[s['i']] = flash_end
            flash_end += s['size']
    flash = bytearray(flash_end - FLASH_BASE)
    ram = bytearray(ram_end - PLUGIN_RAM)
    for i, a in placed.items():
        s = elf.secs[i]
        if s['type'] == 1:
            buf, base = (ram, PLUGIN_RAM) if s['flags'] & 1 else (flash, FLASH_BASE)
            buf[a - base:a - base + s['size']] = elf.content(s)

    def sym_addr(si):
        y = elf.syms[si]
        if y['shndx'] == 0:
            if y['name'] not in ext_syms:
                raise SystemExit('unresolved symbol: %s (not in the export table)' % y['name'])
            return ext_syms[y['name']]
        if y['shndx'] >= 0xFF00:
            raise SystemExit('absolute / common symbol %s not supported' % y['name'])
        if y['shndx'] not in placed:
            raise SystemExit('symbol %s lives in a section that is not loaded (%s)' % (y['name'], elf.secs[y['shndx']]['name']))
        return placed[y['shndx']] + y['value']

    counts = {}
    for rs in elf.secs:
        if rs['type'] == 4:
            raise SystemExit('RELA sections are not supported (ARM uses REL)')
        if rs['type'] != 9:
            continue
        tgt = rs['info']
        if tgt not in placed:
            continue
        ts = elf.secs[tgt]
        buf, base = (ram, PLUGIN_RAM) if ts['flags'] & 1 else (flash, FLASH_BASE)
        for k in range(rs['size'] // 8):
            off, info = struct.unpack_from('<II', elf.data, rs['off'] + k * 8)
            typ, si = info & 0xFF, info >> 8
            name = R_NAMES.get(typ, 'R_ARM_%d' % typ)
            counts[name] = counts.get(name, 0) + 1
            P = placed[tgt] + off
            o = P - base
            if typ in (0, 40):                       # NONE, V4BX
                continue
            S = sym_addr(si)
            thumb = S & 1
            if typ in (2, 38):                       # ABS32, TARGET1
                a = struct.unpack_from('<I', buf, o)[0]
                struct.pack_into('<I', buf, o, (S + a) & 0xFFFFFFFF)
            elif typ == 3:                           # REL32
                a = sx(struct.unpack_from('<I', buf, o)[0], 32)
                struct.pack_into('<I', buf, o, (S + a - P) & 0xFFFFFFFF)
            elif typ in (10, 30):                    # THM_CALL, THM_JUMP24
                hw1, hw2 = struct.unpack_from('<HH', buf, o)
                a = dec_bl(hw1, hw2)
                if not thumb and typ == 10:
                    raise SystemExit('call to an ARM-state function (%s) needs BLX' % elf.syms[si]['name'])
                x = ((S + a) | 1) - P
                x &= ~1
                if not -(1 << 24) <= x < (1 << 24):
                    raise SystemExit('branch out of range (%s)' % elf.syms[si]['name'])
                hw1, hw2 = enc_bl(hw1, hw2, x & 0x1FFFFFF)
                struct.pack_into('<HH', buf, o, hw1, hw2)
            elif typ == 102:                         # JUMP11
                hw = struct.unpack_from('<H', buf, o)[0]
                x = (((S + sx(hw & 0x7FF, 11) * 2) | 1) - P) & ~1
                if not -2048 <= x < 2048:
                    raise SystemExit('JUMP11 out of range')
                struct.pack_into('<H', buf, o, (hw & 0xF800) | ((x >> 1) & 0x7FF))
            elif typ == 103:                         # JUMP8
                hw = struct.unpack_from('<H', buf, o)[0]
                x = (((S + sx(hw & 0xFF, 8) * 2) | 1) - P) & ~1
                if not -256 <= x < 256:
                    raise SystemExit('JUMP8 out of range')
                struct.pack_into('<H', buf, o, (hw & 0xFF00) | ((x >> 1) & 0xFF))
            elif typ in (47, 48):                    # MOVW_ABS_NC, MOVT_ABS
                hw1, hw2 = struct.unpack_from('<HH', buf, o)
                imm = ((hw1 & 0xF) << 12) | (((hw1 >> 10) & 1) << 11) | (((hw2 >> 12) & 7) << 8) | (hw2 & 0xFF)
                a = sx(imm, 16)
                if typ == 47:
                    v = ((S + a) | thumb) & 0xFFFF if elf.syms[si]['type'] == 2 else (S + a) & 0xFFFF
                else:
                    v = ((S + a) >> 16) & 0xFFFF
                hw1 = (hw1 & 0xFBF0) | (v >> 12) | (((v >> 11) & 1) << 10)
                hw2 = (hw2 & 0x8F00) | (((v >> 8) & 7) << 12) | (v & 0xFF)
                struct.pack_into('<HH', buf, o, hw1, hw2)
            else:
                raise SystemExit('relocation type %s (%d) is not implemented by the loader' % (name, typ))
    global LAST_PLACED
    LAST_PLACED = placed
    syms = {y['name']: placed[y['shndx']] + y['value'] for y in elf.syms
            if y['shndx'] in placed and y['name'] and y['bind'] == 1}
    return [(FLASH_BASE, flash), (PLUGIN_RAM, ram)], syms, counts, (flash_end - FLASH_BASE, ram_end - PLUGIN_RAM)


# ---------------------------------------------------------------- emulation

class Machine:
    def __init__(self, images, libm_elf):
        self.uc = Uc(UC_ARCH_ARM, UC_MODE_THUMB | UC_MODE_MCLASS)
        self.uc.ctl_set_cpu_model(UC_CPU_ARM_CORTEX_M7)
        uc = self.uc
        uc.mem_map(0x08000000, 0x00400000)
        uc.mem_map(RAM_BASE, 0x00080000)
        uc.mem_map(0xE0000000, 0x00100000)
        uc.mem_write(SENTINEL, b'\xfe\xe7' * 4)        # b . (never executed: emu_start stops at the sentinel)
        for h in libm_elf.program_headers():
            if h[0] == 1 and h[4]:
                uc.mem_write(h[3], libm_elf.data[h[1]:h[1] + h[4]])
        for addr, buf in images:
            uc.mem_write(addr, bytes(buf))
        uc.mem_write(0xE000ED88, struct.pack('<I', 0xF << 20))            # CPACR: FPU on (as the firmware does)
        self.instr = 0
        self.hook = None

    def call(self, addr, *args, count=False):
        uc = self.uc
        # AAPCS-VFP (hard float): integers and pointers in r0-r3, floats in s0, s1, ... in order.
        ri = si = 0
        for v in args:
            if isinstance(v, float):
                uc.reg_write(UC_ARM_REG_S0 + si, fbits(v))
                si += 1
            else:
                uc.reg_write((UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3)[ri], v & 0xFFFFFFFF)
                ri += 1
        uc.reg_write(UC_ARM_REG_SP, STACK_TOP)
        uc.reg_write(UC_ARM_REG_LR, SENTINEL | 1)
        if count and self.hook is None:
            def cb(_uc, _a, _s, _u):
                self.instr += 1
            self.hook = uc.hook_add(UC_HOOK_CODE, cb)
        elif not count and self.hook is not None:
            uc.hook_del(self.hook)
            self.hook = None
        try:
            uc.emu_start(addr | 1, SENTINEL, count=50_000_000)
        except UcError as e:
            raise SystemExit('emulation fault in 0x%08X: %s (pc=0x%08X)' % (addr, e, uc.reg_read(15)))
        return uc.reg_read(UC_ARM_REG_R0)

    def u32(self, a):
        return struct.unpack('<I', self.uc.mem_read(a, 4))[0]

    def f32(self, a):
        return struct.unpack('<f', self.uc.mem_read(a, 4))[0]

    def cstr(self, a):
        if not a:
            return ''
        out = b''
        while True:
            c = bytes(self.uc.mem_read(a + len(out), 1))
            if c == b'\0':
                return out.decode('latin1')
            out += c


def fbits(x):
    return struct.unpack('<I', struct.pack('<f', x))[0]


def write_wav(path, samples):
    import numpy as np
    d = np.asarray(samples, dtype='<f4').tobytes()
    with open(path, 'wb') as f:
        f.write(b'RIFF' + struct.pack('<I', 36 + len(d)) + b'WAVE' + b'fmt ' + struct.pack('<IHHIIHH', 16, 3, 1, RATE, RATE * 4, 4, 32))
        f.write(b'data' + struct.pack('<I', len(d)) + d)


def main():
    global STATE_ADDR
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('hxp')
    ap.add_argument('--note', type=float, default=48.0)
    ap.add_argument('--velocity', type=float, default=1.0)
    ap.add_argument('--hold', type=float, default=0.4, help='seconds until note_off (block aligned)')
    ap.add_argument('--samples', type=int, default=48000)
    ap.add_argument('--param', action='append', default=[], metavar='IDX=VALUE')
    ap.add_argument('--wav')
    ap.add_argument('--count', type=int, default=1024, help='samples measured for instructions per sample')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--legato-at', type=float, default=None, help='seconds: legato note_on')
    ap.add_argument('--legato-note', type=float, default=55.0)
    ap.add_argument('--pitch-at', type=float, default=None, help='seconds: set_pitch')
    ap.add_argument('--pitch', type=float, default=53.5)
    ap.add_argument('--block', default='48', help='block size 1..48, or "random" (1..48 per block)')
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--state-addr', type=lambda x: int(x, 0), default=STATE_ADDR, help='address of the state block (the HXV shell derives the instance seed from it)')
    a = ap.parse_args()
    STATE_ADDR = a.state_addr
    import random
    rng = random.Random(a.seed)
    if a.block != 'random' and not 1 <= int(a.block) <= HXP_MAX_BLOCK:
        raise SystemExit('--block must be 1..%d or random' % HXP_MAX_BLOCK)

    elf = Elf(open(a.hxp, 'rb').read())
    libm = Elf(open(build_libm(), 'rb').read())
    ext = {y['name']: y['value'] for y in libm.syms if y['shndx'] != 0 and y['name'] in EXPORTS}
    missing = [e for e in EXPORTS if e not in ext]
    if missing:
        raise SystemExit('libm image lacks %s' % missing)
    # App plugins (ABI 2) call firmware services (hx_*, the Lua API, setjmp, string functions) that this harness does not
    # emulate: they resolve to a stub so the file loads, relocates and its descriptor / app table can be checked. Such a
    # plugin is not rendered (the stubs would have to be real).
    svc = re.compile(r'^(hx_|lua|setjmp$|longjmp$|str(len|cmp|ncmp|chr|cspn|str)$|memchr$|snprintf$)')
    for y in elf.syms:
        if y['shndx'] == 0 and y['name'] and y['name'] not in ext and svc.match(y['name']):
            ext[y['name']] = SENTINEL | 1
    images, syms, relocs, (flash_bytes, ram_bytes) = load_plugin(elf, ext)
    if 'hxp_plugin' not in syms:
        raise SystemExit('no global symbol hxp_plugin')
    m = Machine(images, libm)
    d = syms['hxp_plugin']
    (magic, abi, name_p, author_p, state_bytes, flags, nparams, maxv, gnames_p, params_p,
     p_init, p_setparam, p_noteon, p_noteoff, p_setpitch, p_render, p_app) = struct.unpack('<IIIIIIHHIIIIIIIII', bytes(m.uc.mem_read(d, 64)))
    if magic != 0x31505848 or abi != 2:
        raise SystemExit('bad magic / abi: %08X %d' % (magic, abi))
    if ram_bytes > 0x10000 or state_bytes > 0xF000:
        raise SystemExit('plugin RAM (%d) or state (%d) does not fit the test window' % (ram_bytes, state_bytes))
    if state_bytes % 8:
        print('note: state_bytes %d is not a multiple of 8 (fine: the firmware aligns the block)' % state_bytes)
    if nparams > 32:
        raise SystemExit('too many params: %d' % nparams)
    params = []
    for i in range(nparams):
        p = params_p + i * 24
        nm = m.cstr(m.u32(p))
        mn, mx, df = m.f32(p + 4), m.f32(p + 8), m.f32(p + 12)
        unit, dec, grp, _pad = bytes(m.uc.mem_read(p + 16, 4))
        params.append(dict(name=nm, min=mn, max=mx, default=df, unit=unit, decimals=dec, group=grp))
    gnames = [m.cstr(m.u32(gnames_p + 4 * k)) for k in range(8)] if gnames_p else None
    info = dict(name=m.cstr(name_p), author=m.cstr(author_p), state_bytes=state_bytes, flags=flags, params=params,
                group_names=gnames, max_voices=maxv, relocs=relocs, flash_bytes=flash_bytes, ram_bytes=ram_bytes)
    if len(info['name']) > 12:
        raise SystemExit('model name longer than 12 characters')
    if p_app:
        # hxp_app_t: u16 num_outs, u16 flags, out_names, render_multi, transport, ui, grid_size, grid_key, grid_focus, grid_leds
        num_outs, aflags, names_p = struct.unpack('<HHI', bytes(m.uc.mem_read(p_app, 8)))
        fns = struct.unpack('<8I', bytes(m.uc.mem_read(p_app + 8, 32)))
        info['app'] = dict(num_outs=num_outs, flags=aflags, out_names=[m.cstr(m.u32(names_p + 4 * k)) for k in range(num_outs)],
                           functions=dict(zip(['render_multi', 'transport', 'ui', 'grid_size', 'grid_key', 'grid_focus', 'grid_leds'], fns)),
                           in_flash=all(0x08000000 <= f < 0x08400000 for f in fns[:7] if f))
        info['state_aligned'] = STATE_ADDR % 8 == 0
        print('app plugin "%s": state %d bytes, flags %d, %d outputs (%s), app flags %d, flash %d bytes, RAM %d bytes (not rendered: needs firmware services)' % (
            info['name'], state_bytes, flags, num_outs, ' '.join(info['app']['out_names']), aflags, flash_bytes, ram_bytes))
        print('relocations applied: %s' % ', '.join('%s x%d' % kv for kv in sorted(relocs.items())))
        if a.json:
            print(json.dumps(info))
        return 0

    # The firmware hands out a zeroed, 8-byte aligned block of state_bytes (Unicorn RAM starts zeroed).
    state_aligned = STATE_ADDR % 8 == 0
    state_zero = not any(bytes(m.uc.mem_read(STATE_ADDR, max(state_bytes, 1))))
    if not (state_aligned and state_zero):
        raise SystemExit('test harness: state block not aligned / not zero before init')
    m.call(p_init, STATE_ADDR, float(RATE))
    vals = {i: p['default'] for i, p in enumerate(params)}
    for ov in a.param:
        k, v = ov.split('=')
        vals[int(k)] = float(v)
    for i, v in vals.items():
        m.call(p_setparam, STATE_ADDR, i, float(v))
    m.call(p_noteon, STATE_ADDR, float(a.note), float(a.velocity), 0)

    out_addr = 0x20070000
    CANARY = 12345.0
    NCAN = HXP_MAX_BLOCK + 8
    events = [(int(round(a.hold * RATE / HXP_MAX_BLOCK)) * HXP_MAX_BLOCK, 'off')]
    if a.legato_at is not None:
        events.append((int(round(a.legato_at * RATE)), 'legato'))
    if a.pitch_at is not None:
        events.append((int(round(a.pitch_at * RATE)), 'pitch'))
    events.sort(key=lambda e: e[0])
    out = []
    pos = 0
    counted = 0
    overruns = 0
    while pos < a.samples:
        while events and events[0][0] <= pos:
            kind = events.pop(0)[1]
            if kind == 'off':
                m.call(p_noteoff, STATE_ADDR)
            elif kind == 'legato':
                m.call(p_noteon, STATE_ADDR, float(a.legato_note), float(a.velocity), 1)
            else:
                m.call(p_setpitch, STATE_ADDR, float(a.pitch))
        n = HXP_MAX_BLOCK if a.block == '48' else (rng.randint(1, HXP_MAX_BLOCK) if a.block == 'random' else int(a.block))
        n = min(n, a.samples - pos)
        if events:
            n = min(n, max(1, events[0][0] - pos))
        m.uc.mem_write(out_addr, struct.pack('<%df' % NCAN, *([CANARY] * NCAN)))
        count = counted < a.count
        m.call(p_render, STATE_ADDR, out_addr, n, count=count)
        if count:
            counted += n
        got = struct.unpack('<%df' % NCAN, bytes(m.uc.mem_read(out_addr, 4 * NCAN)))
        overruns += sum(1 for x in got[n:] if x != CANARY)
        out.extend(got[:n])
        pos += n
    ips = m.instr / counted if counted else 0.0
    info['instr_per_sample'] = ips
    info['peak'] = max(abs(x) for x in out) if out else 0.0
    info['nonfinite'] = sum(1 for x in out if x != x or abs(x) == float('inf'))
    info['state_aligned'] = state_aligned
    info['state_zero_before_init'] = state_zero
    info['overruns'] = overruns
    if a.wav:
        write_wav(a.wav, out)
    print('plugin "%s" by %s: state %d bytes, flags %d, %d params, flash %d bytes, RAM %d bytes' % (
        info['name'], info['author'], state_bytes, flags, nparams, flash_bytes, ram_bytes))
    for i, p in enumerate(params):
        print('  [%d] P%d %-10s %g..%g def %g unit %d' % (i, p['group'] + 1, p['name'], p['min'], p['max'], p['default'], p['unit']))
    print('relocations applied: %s' % ', '.join('%s x%d' % kv for kv in sorted(relocs.items())))
    print('rendered %d samples, peak %.4f, %d non-finite; %.1f instructions/sample (%.2f%% of a 216 MHz M7 at 48 kHz, 1 IPC)' % (
        len(out), info['peak'], info['nonfinite'], ips, ips * RATE / 216e6 * 100))
    if a.json:
        print(json.dumps(info))
    if overruns:
        print('ERROR: render wrote %d words past its n samples' % overruns)
    return 1 if info['nonfinite'] or overruns else 0


if __name__ == '__main__':
    sys.exit(main())

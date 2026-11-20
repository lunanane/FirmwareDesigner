"""Per-block instruction counts of a .HXP under Unicorn (wraps tools/hermod_plugtest.py).
usage: py -3 -I plugtest_blocks.py <file.HXP> [--note 48] [--blocks 128] [--p IDX=VALUE ...]
Prints one JSON line: avg / worst instructions per sample over the first N blocks of HXP_MAX_BLOCK (48)
(note held, so the trigger block is included)."""
import argparse, importlib.util, json, os, struct, sys

here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('hpt', os.path.join(here, '..', 'hermod_plugtest.py'))
hpt = importlib.util.module_from_spec(spec); spec.loader.exec_module(hpt)

ap = argparse.ArgumentParser()
ap.add_argument('hxp'); ap.add_argument('--note', type=float, default=48.0)
ap.add_argument('--blocks', type=int, default=128); ap.add_argument('--p', action='append', default=[])
a = ap.parse_args()
elf = hpt.Elf(open(a.hxp, 'rb').read())
libm = hpt.Elf(open(hpt.build_libm(), 'rb').read())
ext = {y['name']: y['value'] for y in libm.syms if y['shndx'] != 0 and y['name'] in hpt.EXPORTS}
images, syms, relocs, (fb, rb) = hpt.load_plugin(elf, ext)
m = hpt.Machine(images, libm)
d = syms['hxp_plugin']
f = struct.unpack('<IIIIIIHHIIIIIIII', bytes(m.uc.mem_read(d, 60)))
nparams, params_p = f[6], f[9]
p_init, p_setparam, p_noteon, p_render = f[10], f[11], f[12], f[15]
m.call(p_init, hpt.STATE_ADDR, float(hpt.RATE))
vals = {i: m.f32(params_p + i * 24 + 12) for i in range(nparams)}
for ov in a.p:
    k, v = ov.split('='); vals[int(k)] = float(v)
for i, v in vals.items(): m.call(p_setparam, hpt.STATE_ADDR, i, float(v))
m.call(p_noteon, hpt.STATE_ADDR, float(a.note), 1.0, 0)
per = []
for b in range(a.blocks):
    before = m.instr
    m.call(p_render, hpt.STATE_ADDR, 0x20070000, hpt.HXP_MAX_BLOCK, count=True)
    per.append(m.instr - before)
B = hpt.HXP_MAX_BLOCK
print(json.dumps(dict(avg=sum(per) / (B * len(per)), worst=max(per) / B, first=per[0] / B, blocks=len(per))))

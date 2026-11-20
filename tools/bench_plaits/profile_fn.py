"""Per-function instruction counts of a .HXP under Unicorn (wraps tools/hermod_plugtest.py).
usage: py -3 -I profile_fn.py <file.HXP> [--note 48] [--blocks 128] [--top 25] [--p IDX=VALUE ...]
Same run as plugtest_blocks.py (blocks of 32, note held); prints instructions per sample for
every function symbol (exclusive: inlined callees count in the caller), largest first."""
import argparse, bisect, importlib.util, os, struct, sys
from unicorn import UC_HOOK_CODE

here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('hpt', os.path.join(here, '..', 'hermod_plugtest.py'))
hpt = importlib.util.module_from_spec(spec); spec.loader.exec_module(hpt)

ap = argparse.ArgumentParser()
ap.add_argument('hxp'); ap.add_argument('--note', type=float, default=48.0)
ap.add_argument('--blocks', type=int, default=128); ap.add_argument('--top', type=int, default=25)
ap.add_argument('--p', action='append', default=[])
a = ap.parse_args()
elf = hpt.Elf(open(a.hxp, 'rb').read())
libm = hpt.Elf(open(hpt.build_libm(), 'rb').read())
ext = {y['name']: y['value'] for y in libm.syms if y['shndx'] != 0 and y['name'] in hpt.EXPORTS}
images, syms, relocs, _ = hpt.load_plugin(elf, ext)
placed = hpt.LAST_PLACED
fns = sorted((placed[y['shndx']] + y['value'] & ~1, y['size'], y['name']) for y in elf.syms
             if y['type'] == 2 and y['shndx'] in placed and y['size'])
starts = [f[0] for f in fns]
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
hist = {}
def cb(_uc, addr, _s, _u): hist[addr] = hist.get(addr, 0) + 1
h = m.uc.hook_add(UC_HOOK_CODE, cb)
for b in range(a.blocks):
    m.call(hpt.__dict__.get('x', None) or p_render, hpt.STATE_ADDR, 0x20070000, 32)
m.uc.hook_del(h)
per = {}
for addr, n in hist.items():
    i = bisect.bisect_right(starts, addr) - 1
    name = '?'
    if i >= 0 and addr < fns[i][0] + fns[i][1]: name = fns[i][2]
    per[name] = per.get(name, 0) + n
tot = sum(per.values()); ns = 32 * a.blocks
print('total %.1f instr/sample over %d samples' % (tot / ns, ns))
for name, n in sorted(per.items(), key=lambda x: -x[1])[:a.top]:
    print('%8.1f  %s' % (n / ns, name))

// fd::LuaScript (host) against hostile scripts: each must end as a script
// error, never an abort or a hang. Built and run by test/grid_apps.mjs.
#include <math.h>
#include <stdio.h>
#include <string.h>

#include "fd/lua_node.h"

namespace fd { namespace host { const char* sampleRoot = ""; } }

static int failures = 0;
static void check(bool ok, const char* what, const char* detail = "") {
  printf("%s %s %s\n", ok ? "ok  " : "FAIL", what, detail);
  if (!ok) ++failures;
}

static const char* kPorts = "keys:keys,x:float,go:trig|leds:leds,y:float,c:playcmd";

static void run(fd::LuaScript& s, int frames, fd::PlayCmd* cmd = nullptr, float* y = nullptr) {
  fd::GridKeys keys;
  keys.w = 16; keys.h = 8; keys.n = 1; keys.ev[0] = fd::GridKey{2, 3, 1};
  for (int f = 0; f < frames; ++f) {
    const fd::GridLeds* leds = nullptr;
    float yy = 0.0f;
    fd::PlayCmd c;
    s.tick<3>(uint32_t(f), static_cast<const fd::GridKeys*>(&keys), 0.5f, f == 1, leds, yy, c);
    if (cmd) *cmd = c;
    if (y) *y = yy;
  }
}

int main() {
  fd::Context ctx{48000.0f, 48, 0};
  {
    fd::LuaScript s;
    s.init(ctx);
    const char src[] = "function tick(ms) while true do end end";
    s.load(src, sizeof src - 1, "runaway.lua", kPorts);
    run(s, 3);
    check(strstr(s.error(), "took too long") != nullptr, "an endless loop becomes a script error", s.error());
  }
  {
    fd::LuaScript s;
    s.init(ctx);
    const char src[] = "function tick(ms) out.c:start(); while true do pcall(function() while true do end end) end end";
    s.load(src, sizeof src - 1, "sneaky.lua", kPorts);
    fd::PlayCmd c;
    c.play = true;
    run(s, 3, &c);
    check(strstr(s.error(), "caught its own errors") != nullptr, "a runaway that catches its own budget errors is stopped", s.error());
    check(!c.play, "a failed script silences its players");
  }
  {
    fd::LuaScript s;
    s.init(ctx);
    const char src[] = "t = {} function tick() for i = 1, 100000 do t[#t + 1] = string.rep('x', 64) .. i end end";
    s.load(src, sizeof src - 1, "hog.lua", kPorts);
    run(s, 2);
    check(strstr(s.error(), "memory") != nullptr && s.memPeak() <= 192 * 1024, "the memory cap turns a hog into a script error", s.error());
  }
  {
    fd::LuaScript s;
    s.init(ctx);
    const char src[] = "ok = pcall(load, string.dump(function() end)); f, e = load(string.dump(function() end)); assert(f == nil, 'binary chunk loaded')";
    s.load(src, sizeof src - 1, "binary.lua", kPorts);
    check(s.error()[0] == 0, "load() refuses binary chunks", s.error());
  }
  {
    fd::LuaScript s;
    s.init(ctx);
    const char src[] = "setmetatable(inp, {__newindex = function() error('no writes') end})";
    s.load(src, sizeof src - 1, "meta.lua", kPorts);
    run(s, 2);
    check(strstr(s.error(), "no writes") != nullptr, "an error raised while inputs are written is caught", s.error());
  }
  {
    fd::LuaScript s;
    s.init(ctx);
    const char src[] =
        "function tick() out.y = 0/0; out.c.cut_pos = 0/0; out.c.lo = -5; out.c.hi = 1e9;"
        " out.c.folder = 1e12; out.c.cut_seq = -1; out.c.rate = 1/0 end";
    s.load(src, sizeof src - 1, "garbage.lua", kPorts);
    fd::PlayCmd c;
    float y = 0.0f;
    run(s, 2, &c, &y);
    check(s.error()[0] == 0, "garbage values are no error", s.error());
    check(c.cutPos == 0.0f && c.lo == 0.0f && c.hi == 1.0f && c.folder == 4095 && c.speed == 16.0f,
          "playcmd fields are clamped (NaN -> 0)");
    check(isnan(y), "float outputs pass through as they are (players clamp what they use)");
  }
  {
    fd::LuaScript s;
    s.init(ctx);
    const char src[] = "n = 0; function event_grid(x, y, z) n = n + x * 100 + y end; function on_go() n = n + 0.5 end;"
                       " function tick() out.y = n end";
    s.load(src, sizeof src - 1, "events.lua", kPorts);
    float y = 0.0f;
    run(s, 3, nullptr, &y);
    check(y == 3 * 304 + 0.5f, "event_grid gets 1-based keys every frame, on_<trig> fires once");
    s.load(src, sizeof src - 1, "events.lua", kPorts);
    run(s, 1, nullptr, &y);
    check(y == 304.0f && s.error()[0] == 0, "load() again starts a fresh state");
  }
  return failures ? 1 : 0;
}

/* Lua 5.4.7 as one C translation unit (core + the libraries a script node
 * opens: base, coroutine, table, string, math, utf8). Compiled as C by the
 * targets that run scripts themselves (host preview); see docs/GRID_APPS.md. */
#define LUA_CORE
/* Fixed string-hash seed instead of time + addresses: preview renders repeat exactly. */
#define luai_makeseed(L) 0x46443031u
#include "lprefix.h"
#include "lapi.c"
#include "lcode.c"
#include "lctype.c"
#include "ldebug.c"
#include "ldo.c"
#include "ldump.c"
#include "lfunc.c"
#include "lgc.c"
#include "llex.c"
#include "lmem.c"
#include "lobject.c"
#include "lopcodes.c"
#include "lparser.c"
#include "lstate.c"
#include "lstring.c"
#include "ltable.c"
#include "ltm.c"
#include "lundump.c"
#include "lvm.c"
#include "lzio.c"
#include "lauxlib.c"
#include "lbaselib.c"
#include "lcorolib.c"
#include "lmathlib.c"
#include "lstrlib.c"
#include "ltablib.c"
#include "lutf8lib.c"

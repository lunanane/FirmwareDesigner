--[[@fd-node
{
  "type": "app.mlr",
  "label": "MLR",
  "category": "Grid apps",
  "doc": "mlr-style live sample cutting on a 16x8 grid, four tracks. Row 1: track select (keys 1-4), start / stop (6-9), quantise (12), MENU (16, hold). Rows 2-5: one track each; the lit key is the playhead. Press a key: jump there (inside a running loop the loop stays, outside it the whole sample loops again). Hold a key and press a second one in the same row: loop between them, forwards if the second is to the right, backwards if it is to the left. Hold MENU: row 2 shows the folders of the sample library (up to 16), rows 3-8 the samples of the open folder (up to 96); press a sample to load it on the selected track. Draws with on / off only (blink rates mark the second state), so it reads on non-varibright grids.",
  "inputs": [
    {"name": "keys", "type": "keys", "doc": "from Grid In"},
    {"name": "menu", "type": "bool", "doc": "a hardware MENU button; works like holding grid key 16 of row 1"},
    {"name": "pos1", "type": "float", "doc": "track playheads (fraction of the sample), from the players"},
    {"name": "pos2", "type": "float"},
    {"name": "pos3", "type": "float"},
    {"name": "pos4", "type": "float"}
  ],
  "outputs": [
    {"name": "leds", "type": "leds", "doc": "to Grid Out"},
    {"name": "cmd1", "type": "playcmd", "doc": "to the Sample Player of track 1"},
    {"name": "cmd2", "type": "playcmd"},
    {"name": "cmd3", "type": "playcmd"},
    {"name": "cmd4", "type": "playcmd"}
  ]
}
@]]

-- Drawing uses on and off only, so the app reads the same on a varibright
-- grid and on an on/off (series) one. A second state is a blink:
--   steady      playhead of a playing track, active keys
--   fast blink  loop ends, the open folder, the loaded sample
--   slow blink  playhead of a stopped track
local OFF, ON = 0, 15

local TRACKS = 4
local COLS = 16
local FIRST_TRACK_ROW = 2           -- rows 2..5 are tracks 1..4
local KEY_RUN = 6                   -- row 1, keys 6..9: start / stop per track
local KEY_QUANT = 12
local KEY_MENU = 16

-- Port names built once: per-frame code allocates nothing, so the Lua heap
-- stays flat on the device (no garbage to collect while playing).
local POS = {}
for t = 1, TRACKS do POS[t] = "pos" .. t end

local track = {}                    -- per track: player, held keys, loop
local selected = 1
local quantise = true
local menu_key = false              -- grid MENU key held
local was_menu = false
local folder = 1                    -- folder shown in the menu
local dirty = true
local last_draw = 0

local function menu_open() return menu_key or inp.menu end

-- ---------------------------------------------------------------- tracks

-- Column c (1..16) as a position in the sample.
local function at(c) return (c - 1) / COLS end

local function load_sample(t, f, i, start)
  local tr = track[t]
  tr.folder, tr.file = f, i
  tr.loop, tr.dir = nil, 1
  tr.player:sample(f, i)
  tr.player:loop(0, 1, 1)
  tr.player:cut(0, quantise)
  if start then tr.player:start() end
end

function init()
  for t = 1, TRACKS do
    track[t] = {
      player = out["cmd" .. t],
      held = {},                    -- columns held in this row, in press order
      loop = nil,                   -- {first, second} key of a running sub-loop
      dir = 1,
      folder = 0, file = 0,
    }
  end
  -- Start with something loaded (not playing): folder 1's first two samples
  -- on tracks 1-2, folder 2's on tracks 3-4, whatever exists.
  for t = 1, TRACKS do
    local f = t <= 2 and 1 or 2
    local i = t <= 2 and t or t - 2
    if f <= samples.folders() and i <= samples.count(f) then load_sample(t, f, i, false) end
  end
end

local function in_loop(tr, c)
  if not tr.loop then return false end
  return c >= math.min(tr.loop[1], tr.loop[2]) and c <= math.max(tr.loop[1], tr.loop[2])
end

-- One key in a track row: jump there. Inside a running loop the loop stays
-- (re-cut it); outside it, the whole sample loops forwards again.
local function jump(t, c)
  local tr = track[t]
  if not in_loop(tr, c) then
    tr.loop, tr.dir = nil, 1
    tr.player:loop(0, 1, 1)
  end
  tr.player:cut(at(c), quantise)
  tr.player:start()
end

-- Second key while the first is held: loop between the two columns. To the
-- right of the first key: forwards from the first; to the left: backwards
-- from the first.
local function loop(t, a, b)
  local tr = track[t]
  local lo, hi = math.min(a, b), math.max(a, b)
  tr.loop = tr.loop or {}
  tr.loop[1], tr.loop[2] = a, b
  tr.dir = b > a and 1 or -1
  tr.player:loop(at(lo), at(hi + 1), tr.dir)
  tr.player:cut(tr.dir > 0 and at(lo) or at(hi + 1), quantise)
  tr.player:start()
end

local function track_key(t, c, z)
  local held = track[t].held
  if z == 1 then
    if #held == 0 then jump(t, c) else loop(t, held[1], c) end
    held[#held + 1] = c
  else
    for k = #held, 1, -1 do if held[k] == c then table.remove(held, k) end end
  end
end

-- Start / stop key. Starting waits for the next 16th like a jump (a stopped
-- player holds silent until its cut lands), at the position it stopped at.
local function start_stop(t)
  local p = track[t].player
  if p.play then
    p:stop()
  else
    p:cut(inp[POS[t]], quantise)
    p:start()
  end
end

-- ---------------------------------------------------------------- the menu

local function menu_key_press(x, y)
  if y == 2 then                                        -- a folder
    if x <= samples.folders() then folder = x end
  elseif y >= 3 then                                    -- a sample of that folder
    local i = (y - 3) * COLS + x
    if i <= samples.count(folder) then load_sample(selected, folder, i, true) end
  end
end

local function menu_opened()
  for t = 1, TRACKS do track[t].held = {} end            -- keys held under the menu are gone
  if track[selected].folder > 0 then folder = track[selected].folder end
end

-- ---------------------------------------------------------------- keys

function event_grid(x, y, z)
  dirty = true
  if y == 1 then
    if x == KEY_MENU then
      if z == 1 and not menu_open() then menu_opened() end
      menu_key = z == 1
    elseif z == 0 then return
    elseif x <= TRACKS then selected = x                -- also while MENU is held
    elseif x >= KEY_RUN and x < KEY_RUN + TRACKS then start_stop(x - KEY_RUN + 1)
    elseif x == KEY_QUANT then quantise = not quantise
    end
  elseif menu_open() then
    if z == 1 then menu_key_press(x, y) end
  elseif y >= FIRST_TRACK_ROW and y < FIRST_TRACK_ROW + TRACKS then
    track_key(y - FIRST_TRACK_ROW + 1, x, z)
  end
end

-- ---------------------------------------------------------------- drawing

local function draw_top_row()
  for t = 1, TRACKS do
    grid_led(t, 1, t == selected and ON or OFF)
    grid_led(KEY_RUN + t - 1, 1, track[t].player.play and ON or OFF)
  end
  grid_led(KEY_QUANT, 1, quantise and ON or OFF)
  grid_led(KEY_MENU, 1, menu_open() and ON or OFF)
end

local function draw_tracks(fast, slow)
  for t = 1, TRACKS do
    local y = FIRST_TRACK_ROW + t - 1
    local tr = track[t]
    if tr.file > 0 then                                 -- the playhead: steady, slow blink when stopped
      local c = math.floor(inp[POS[t]] * COLS) + 1
      if c > COLS then c = COLS end
      grid_led(c, y, (tr.player.play or slow) and ON or OFF)
    end
    if tr.loop and fast then                            -- loop ends blink fast (on top)
      grid_led(tr.loop[1], y, ON)
      grid_led(tr.loop[2], y, ON)
    end
  end
end

local function draw_menu(fast)
  local sel = track[selected]
  for f = 1, math.min(samples.folders(), COLS) do
    grid_led(f, 2, (f ~= folder or fast) and ON or OFF) -- the open folder blinks
  end
  for i = 1, math.min(samples.count(folder), 6 * COLS) do
    local x, y = (i - 1) % COLS + 1, 3 + (i - 1) // COLS
    local loaded = sel.folder == folder and sel.file == i
    grid_led(x, y, (not loaded or fast) and ON or OFF) -- the selected track's sample blinks
  end
end

function tick(ms)
  local menu = menu_open() and true or false
  if menu and not was_menu and not menu_key then menu_opened() end   -- the hardware button (the grid key opens it at once)
  if menu ~= was_menu then dirty = true end
  was_menu = menu
  if not dirty and ms - last_draw < 30 then return end   -- redraw on keys, else ~33 frames / s
  dirty, last_draw = false, ms
  local fast = (ms // 125) % 2 == 0
  local slow = (ms // 500) % 2 == 0
  grid_led_all(OFF)
  draw_top_row()
  if menu then draw_menu(fast) else draw_tracks(fast, slow) end
  grid_refresh()
end

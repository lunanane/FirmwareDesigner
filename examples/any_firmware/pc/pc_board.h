// Extras of the desktop board (pc_board.cpp) that pc_main.cpp uses to simulate a card and a clock.
// These are NOT part of board.h: a real board has no use for them.

#ifndef FD_PC_BOARD_H_
#define FD_PC_BOARD_H_

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

void pc_board_set_root(const char* dir);               // the sample library folder
void pc_board_set_time_ms(uint32_t ms);                // what board_millis() returns (simulated time)

// A simulated card. Every board_fs_read() costs `latency_us + bytes * us_per_kb / 1024` of
// simulated time. The main loop is blocked for that long (audio keeps running), which is what a
// real blocking SD read does. 0, 0 = an infinitely fast card.
void pc_board_set_card(uint32_t latency_us, uint32_t us_per_kb);
uint64_t pc_board_take_cost_us(void);                  // the cost accumulated since the last call; resets it

void pc_board_pass_begin(void);                        // a main-loop pass starts: reset the per-pass counters

typedef struct {
  uint32_t reads, bytes;
  uint32_t max_read_bytes;                             // the largest single read
  uint32_t max_reads_per_pass;                         // the most reads in one main-loop pass
  uint32_t lists, led_frames;
} pc_board_stats_t;
void pc_board_get_stats(pc_board_stats_t* s);

#ifdef __cplusplus
}
#endif

#endif  // FD_PC_BOARD_H_

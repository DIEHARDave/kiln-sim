// Sleigh the Demons on the simulator's page: takes the place of the game's
// sl_net.c (its web server for the phone), sl_screen.c (the printer's
// framebuffer) and sl_addr.c (the address for the QR code). The page is the one client: it
// gets the pictures, the sounds and the music as events (player.js) and
// calls the page_* functions with keys and touches.
//
// Copyright (C) 2026  Hunter Laux
// SPDX-License-Identifier: GPL-2.0-or-later
#include <emscripten.h>
#include <string.h>
#include "sl.h"

sl_stats_t sl_stats;
static uint8_t pal[768];
static int state, visible = 1;

EM_JS(void, js_frame, (const uint8_t *pix, const uint8_t *rgb), { Module.onFrame(pix, rgb); });
EM_JS(void, js_event, (const uint8_t *m, int n), { Module.onEvent(HEAPU8.slice(m, m + n)); });
EM_JS(void, js_state, (int s), { Module.onState(s); });

int  sl_net_init(const char *ip, int port, const char *web) { (void)ip; (void)port; (void)web; return 0; }
void sl_net_web(const char *dir) { (void)dir; }
void sl_net_shutdown(void) {}

// The engine's waiting: back to the browser for that long
void sl_net_poll(int ms) { if (ms > 0) emscripten_sleep(ms); }

// The page is always there; hidden, it wants no pictures and the game waits
int  sl_net_clients(void) { return 1; }
int  sl_net_active(void) { return visible; }
int  sl_net_pictures(void) { return visible; }
int  sl_net_ready(void) { return 1; }
int  sl_net_sound(void) { return 1; }
void sl_net_screens(void) {}
void sl_net_roles(void) {}

void sl_net_palette(const uint8_t *rgb) { memcpy(pal, rgb, sizeof pal); }
const uint8_t *sl_net_pal(void) { return pal; }
void sl_net_frame(const uint8_t *pix)
{
    // with the EXIT field in the corner, as on the printer's screen
    uint8_t save[40 * 16], *p = (uint8_t *)pix;
    sl_touch_mark(p, save, 0);
    js_frame(p, pal);
    sl_touch_mark(p, save, 1);
}
void sl_net_state(int s) { if (s != state) js_state(s); state = s; }
void sl_net_event(const void *m, size_t n) { js_event(m, (int)n); }
void sl_net_music(const void *m, size_t n) { js_event(m, (int)n); }
void sl_net_volume(int v) { (void)v; }
void sl_net_to(int client, const void *m, size_t n) { (void)client; (void)m; (void)n; }

// The printer's screen and network: none here (sl_screen_on stays 0)
int  sl_screen_open(const char *path, int depth, int fit) { (void)path; (void)depth; (void)fit; return -1; }
int  sl_screen_ok(void) { return 0; }
void sl_screen_redraw(void) {}
int  sl_screen_draw(const uint8_t *pix, const uint8_t *rgb) { (void)pix; (void)rgb; return 0; }
size_t sl_screen_read(uint32_t *since, uint8_t *out, size_t max) { (void)since; (void)out; (void)max; return 0; }
int  sl_addr_set(const char *a) { (void)a; return 0; }
int  sl_addr(char *out, size_t max) { (void)out; (void)max; return 0; }

// From the page
EMSCRIPTEN_KEEPALIVE void page_key(int down, int key) { sl_key(down, (uint8_t)key); }
EMSCRIPTEN_KEEPALIVE void page_touch(int down, int x, int y) { sl_touch(down, x, y, state); }
EMSCRIPTEN_KEEPALIVE void page_still_held(void) { sl_still_held(); }
EMSCRIPTEN_KEEPALIVE void page_next_toy(void) { sl_next_weapon(); }
EMSCRIPTEN_KEEPALIVE void page_visible(int v)
{
    if (visible && !v) { sl_release_all(); sl_player_away(); }
    visible = v;
}
EMSCRIPTEN_KEEPALIVE void page_release(void) { sl_release_all(); }
// A lump of the data file (a sound, a song); page_lump_len() has its length
static size_t lump_len;
EMSCRIPTEN_KEEPALIVE const uint8_t *page_lump(const char *name)
{
    const uint8_t *p = sl_lump(name, &lump_len);
    if (!p) lump_len = 0;
    return p;
}
EMSCRIPTEN_KEEPALIVE int page_lump_len(void) { return (int)lump_len; }

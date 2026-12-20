// Klipper's MCU code in WebAssembly: entry point.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include "command.h" // DECL_COMMAND_FLAGS
#include "sched.h" // sched_main

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
// The board's reset line: JavaScript throws this instance away and starts a
// fresh one (the host sees the reboot as on the real board)
EM_ASYNC_JS(void, js_reset, (void), { await Module.wasmReset(); });
#else
static void js_reset(void) {}
#endif

// As src/generic/armcm_reset.c: the host's FIRMWARE_RESTART
void
command_reset(uint32_t *args)
{
    for (;;)
        js_reset();
}
DECL_COMMAND_FLAGS(command_reset, HF_IN_SHUTDOWN, "reset");

#ifdef __EMSCRIPTEN__
// Runs for good; it yields to JavaScript in irq_wait() (Asyncify)
EMSCRIPTEN_KEEPALIVE void
wasm_main(void)
{
    sched_main();
}
#else
// The native build only generates Klipper's tables (compile_time_request.c)
int
main(void)
{
    sched_main();
    return 0;
}
#endif

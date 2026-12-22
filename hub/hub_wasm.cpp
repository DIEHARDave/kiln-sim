// SPDX-License-Identifier: GPL-3.0-or-later
// The LaneTag Hub's multiplexer core (lanetag-hub src/mux.cpp, the code
// the boards run) as a WebAssembly module for the simulator. The page
// gives it the IFS units behind the hub (src/emu/lanetag_hub.js): one
// import, unit_transact, sends one command to one unit and returns its
// reply.
//
// Exports: hub_init(units), hub_in() (a buffer for one host line),
// hub_handle(len) -> reply length (the reply at hub_out()), and
// hub_refresh(ms) for the hub's background F13 polls.
//
// This file may be distributed under the terms of the GNU GPLv3 license.
#include <cstring>
#include <string>

#include "mux.h"

extern "C" {
__attribute__((import_module("env"), import_name("unit_transact")))
int unit_transact(int unit, const char* cmd, int len, char* out, int cap);
}

namespace {

constexpr int BUF = 2048;
char inBuf[BUF], outBuf[BUF], unitBuf[BUF];

struct JsBus : UnitBus {
    bool transact(int unit, const std::string& cmd, std::string& reply) override {
        int n = unit_transact(unit, cmd.data(), int(cmd.size()), unitBuf, BUF);
        if (n <= 0) return false;
        reply.assign(unitBuf, n);
        while (!reply.empty() && (reply.back() == '\r' || reply.back() == '\n'))
            reply.pop_back();
        return !reply.empty();
    }
};

JsBus bus;
Mux* hub = nullptr;

}  // namespace

extern "C" {

__attribute__((export_name("hub_init")))
int hub_init(int units) {
    delete hub;
    hub = new Mux(bus, units);
    return hub->channelCount();
}

__attribute__((export_name("hub_in")))
char* hub_in() { return inBuf; }

__attribute__((export_name("hub_out")))
char* hub_out() { return outBuf; }

__attribute__((export_name("hub_handle")))
int hub_handle(int len) {
    if (!hub || len < 0 || len > BUF) return 0;
    std::string reply = hub->handle(std::string(inBuf, len));
    int n = int(reply.size());
    if (n > BUF) n = BUF;
    memcpy(outBuf, reply.data(), n);
    return n;
}

__attribute__((export_name("hub_refresh")))
int hub_refresh(unsigned ms) { return hub && hub->refresh(ms) ? 1 : 0; }

__attribute__((export_name("hub_active_unit")))
int hub_active_unit() { return hub ? hub->activeUnit() : -1; }

}

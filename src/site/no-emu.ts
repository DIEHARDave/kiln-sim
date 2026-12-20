// The kilnos.org build's stand-in for src/emu/emuprinter.ts and
// src/emu/session.ts (vite.site.config.ts points them here): the site has
// only the simulated printer, so the emulator's code isn't bundled.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

const absent = () => new Error('the emulated printer is not in this build');

export class EmulatedPrinter {
  constructor(..._args: unknown[]) { throw absent(); }
}
export class KlippyTransport {
  constructor() { throw absent(); }
}
export type Session = never;
export function startSession(..._args: unknown[]): Promise<never> {
  return Promise.reject(absent());
}

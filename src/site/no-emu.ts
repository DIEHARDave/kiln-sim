// The kilnos.org build's stand-in for src/emu/session.ts (vite.site.config.ts
// points it here): the site has no QEMU emulator (it needs cross-origin
// isolation), so its code isn't bundled.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

const absent = () => new Error('the emulated printer is not in this build');

export type Session = never;
export function startSession(..._args: unknown[]): Promise<never> {
  return Promise.reject(absent());
}

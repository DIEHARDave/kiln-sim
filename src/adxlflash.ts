// The FLSun V400's accelerometer board, emulated (qemu/hw/arm/kiln_adxl.c):
// what its flash holds. The board starts with FLSun's own firmware, a dump
// of a real one (public/fw/v400-adxl-flash.bin, py/stage.sh; not in this
// repository), and keeps what is flashed onto it across reloads, in the
// browser, as the real board does: Kiln OS's firmware stays until it is
// rolled back. With it, what the printer keeps about the board: the backup
// of FLSun's firmware Kiln takes before its first flash.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { DiskFiles } from './emu/disk';
import { tx } from './power';

const KEY = 'adxl-board';
const IMAGE = '/fw/v400-adxl-flash.bin';
const SIZE = 128 * 1024; // the chip's whole flash

export interface AdxlKept { flash?: Uint8Array; files?: DiskFiles }

/** FLSun's firmware as the board comes with it; null: this simulator has no dump */
export async function shippedFlash(): Promise<Uint8Array | null> {
  try {
    const r = await fetch(IMAGE);
    const image = r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
    // (a server that answers any path with the page: not the image)
    return image?.length === SIZE ? image : null;
  } catch {
    return null;
  }
}

/** What the board and the printer kept from before */
export async function kept(): Promise<AdxlKept> {
  try {
    return (await tx<AdxlKept | undefined>('readonly', (s) => s.get(KEY))) ?? {};
  } catch {
    return {}; // no IndexedDB (a private window): the board as shipped
  }
}

let last: AdxlKept = {};
/** Keep the board's flash, or the printer's files about it, as they are now */
export async function keep(what: AdxlKept): Promise<void> {
  last = { ...last, ...what };
  const now = last;
  try { await tx('readwrite', (s) => s.put(now, KEY)); } catch { /* not kept */ }
}

/** A board as shipped again, and a printer that never saw one */
export async function forget(): Promise<void> {
  last = {};
  try { await tx('readwrite', (s) => s.delete(KEY)); } catch { /* nothing kept */ }
}

/** The board to boot: its flash as kept, or as shipped; null without an image */
export async function board(): Promise<{ flash: Uint8Array; files?: DiskFiles } | null> {
  const [shipped, was] = await Promise.all([shippedFlash(), kept()]);
  if (!shipped) return null;
  last = was;
  return { flash: was.flash?.length === SIZE ? was.flash : shipped, files: was.files };
}

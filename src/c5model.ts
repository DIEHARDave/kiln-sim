// SPDX-License-Identifier: GPL-3.0-or-later
// The Creator 5's model (Simulator Settings, Model): the Creator 5 or the
// Creator 5 Pro. Kiln OS runs one image and the same board firmware on
// both; kiln-model (docs/creator5/model-detection.md) tells them apart at
// boot and, on a Pro, writes /run/kiln/klipper/enclosure.cfg, which
// includes creator5-pro.cfg: the doors, the chamber light, the chamber
// fans, its temperature sensor. The page does the same with
// kiln-sim-enclosure.cfg beside c5-kiln.cfg (py/kiln_c5_config.py) on the
// emulated boards, and with the image's own enclosure.cfg on Kiln OS's
// Klipper (py/stage_kiln.sh). The model's view shows the door, the back
// panel and the hood only on a Pro.

export type C5Model = 'base' | 'pro';

const KEY = 'kiln-sim.c5model';

/** The model picked (default the Pro, the page's printer before there was a choice) */
export function c5Model(): C5Model {
  try {
    return localStorage.getItem(KEY) === 'base' ? 'base' : 'pro';
  } catch {
    return 'pro';
  }
}

export function setC5Model(m: C5Model): void {
  localStorage.setItem(KEY, m);
}

/** The model's name, as Moonraker's clients show the printer */
export function c5Name(m: C5Model): string {
  return m === 'pro' ? 'Flashforge Creator 5 Pro' : 'Flashforge Creator 5';
}

/** kiln-sim-enclosure.cfg, beside c5-kiln.cfg (py/kiln_c5_config.py) */
export const ENCLOSURE_CFG = 'kiln-sim-enclosure.cfg';

/** kiln-sim-enclosure.cfg for the model: what kiln-model's enclosure.cfg includes, or nothing */
export function enclosureConfig(m: C5Model): string {
  return m === 'pro'
    ? '# kiln-model: enclosure (model)\n[include kiln/creator5-pro.cfg]\n'
    : '# kiln-model: a Creator 5, no enclosure (on the printer: no enclosure.cfg)\n';
}

/** Kiln OS's Klipper image (py/stage_kiln.sh): the file kiln-model writes on a Pro only */
export const IMAGE_ENCLOSURE_CFG = '/run/kiln/klipper/enclosure.cfg';

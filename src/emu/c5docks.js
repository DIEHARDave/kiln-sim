// The Creator 5's moving and fixed bodies, for collisions: the carriage (the
// "extruder": coupling plate, fork, probe pin) and the tool it holds; the
// docked tools, the dock wall's pins and end steps; the bed (sheet, carrier
// strip, alignment stops). Boxes in Klipper's frame (X, Y of T0's nozzle,
// mm; tool offsets of +-3 mm are left out), heights h from the probe pin's
// tip (up is +; the bed's top is at h = -Z, as Z 0 is where the bed meets
// the pin). Not a CAD model: every size is fitted to what is known, each
// with its source in DIM below; docs/c5-docks.md has the reasoning, the
// photos' description and the measurements that would firm it up.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

/**
 * The carriage's X, Y at each tool in its dock: the unit's stock
 * extruder.json (x_check_pos.., y_check_pos..), which the carriage stopped
 * at to within 0.1 mm while stock changed tools (Kiln OS
 * docs/creator5/stock-klipper.md, "Tool docks").
 */
export const DOCKS = Object.freeze([
  [297.394, 55.666],
  [296.971, 105.36],
  [296.908, 155.457],
  [297.325, 205.149],
]);

/**
 * Sizes (mm). u is X and v is Y from the nozzle (the carriage's
 * reference), as a box [u0, u1] x [v0, v1].
 */
export const DIM = Object.freeze({
  // The probe pin, from the nozzle (Kiln OS probe-kiln.cfg x_offset -13,
  // y_offset -4): in the fork's slot, just ahead of the coupling plate
  // (photos). Its tip is h = 0.
  pin: [-13, -4],
  // The coupling plate (three balls, the extruder's drive socket; photos)
  // meets a tool's coupling face here: a few mm behind the pin.
  plateU: -18,
  // A tool's depth, coupling face to back (holes and magnet for the dock's
  // pins; photos): fitted to "past X 256 a moving head clips a docked
  // tool" (OpenCreator's note; Kiln OS's zone x_min): the held tool's front
  // (plateU + toolDepth) meets a docked one's face (dock X + plateU) at
  // X = dock X - toolDepth: just past 256 for the nearest dock (T2,
  // 296.908).
  toolDepth: 40.9,
  // A tool's and the carriage's width (Y), and the tool's latch lever on
  // its +Y side only (photos), which rests out. Fitted to the owner's check
  // on the printer (12-22): T1 held at X 274, Y 250 is 1 mm or less from
  // the docked T3's lever: width/2 + width/2 + lever = 44 leaves 0.85 mm
  // there. (Stock's app purges at down to Y 246, which can't be with this
  // gap; the check on the printer counts.)
  // Equal widths: the plate and a tool's face mate edge to edge (photos).
  toolWidth: 36,
  carriageWidth: 36,
  lever: 8,
  // The carriage behind its plate (motor, blower, belts' clamps): a
  // rectangular block (the owner, 12-19: not tapered) hanging under the
  // beam's rail, the beam crossing it near its front. Measured with a ruler
  // (the owner's photos, 12-20): 60 mm wide (58.6-61.6 in four photos), its
  // back face 74 mm behind the nozzle (29.3 past the beam's back edge;
  // range -70 to -78). They only matter away from the docks (the plate's
  // own width here is the tool's: a wider one would hit the next docked
  // tool at every pick-up; the drawn plate and fork are wider, but under the
  // docked tools' shells, where this flat model doesn't reach).
  carriageDepth: 56,
  bodyWidth: 60,
  // The shelf along the left wall (-X; the top of the shroud over the Z
  // columns), the box with a lens at its door end: about 34 mm of gap past
  // the sheet's -X edge, then about 42 mm deep (photos with a ruler, 12-19;
  // the owner, 12-19: not along the back, there is no shelf there). Its top
  // is under the carriage (estimated: 6 mm below the nozzle's height).
  shelfGap: 34,
  shelfDepth: 42,
  shelfTop: -6,
  // The fork's two prongs reach past the plate toward the docks, under a
  // held tool, around its nozzle (photos): estimated.
  forkLength: 30,
  // A tool hangs on its dock's two pins (one either side of the dock's
  // magnet, photos) and slides onto them about 20 mm, where stock's dock
  // switch opens (X about 277). Pins are this far either side of the dock's
  // Y (estimated, photos) and reach this far out of the wall (estimated:
  // the 20 mm plus the holes' play).
  pinV: 12,
  pinLength: 25,
  // The wall steps forward past T3 (+Y) and T0 (-Y) (photos: a few mm from
  // the docked T3's lever side). How far toward -X it comes is bounded by
  // stock's purge spot: a tool held at X 276, Y 255 must clear it, so
  // its face is no nearer than 276 + the held tool's front. The front step
  // mirrors the back one (the wall is symmetric, photos).
  stepGap: 3,
  // The back step stands further from T3: on the owner's tape (12-21) its
  // top plate's tip is about 47 mm from T3's center (T3's PTFE clip 39 mm
  // and cable boot 51 mm from it, its coupling plate's edge 33 mm), so
  // 47 - toolWidth / 2 - lever. The front step's gap is not measured yet.
  backStepGap: 21,
  stepX: 276 + 23,
  // Heights: a held or docked tool's nozzle hangs this far below the pin
  // (Kiln OS: 2.84-3.05 mm on the tested unit, default_drop 5 when unknown)
  drop: 3,
  // The bed: the sheet at least over the mesh area (Kiln OS bed_mesh 0-250
  // both ways), its rectangle about sheetEdge past it. Two tabs stick out,
  // each with 45-degree ends (outs from the base span given): on the front
  // edge (-Y, the door) the handle, the wide one, a small hole in each of
  // its corners (on the AD5X they take a clip-on plastic handle for lifting
  // the sheet after a print); on the back edge (+Y) a narrower guide. Sizes scaled from
  // a top-down photo of the sheet on the bed (about 0.22 mm per pixel,
  // +-15%). Both reach past Y's limits (-5, 260): the nozzle can be over
  // them, and they count as sheet
  sheet: [0, 250, 0, 250],
  sheetEdge: 4,
  handle: { out: 10, x: [50, 200] },
  guide: { out: 10, x: [68, 182] },
  // The gray shelf beside the sheet on the docks' side (it rides with the
  // bed): its top 14 mm under the sheet's, 11 mm thick, its back end 90 mm
  // behind the shipping bracket's M3 hole, which is 17.1 mm from the sheet's
  // +X edge and 150 mm in front of its back edge; a cutout beside the hole
  // for the black strip, its two screws 45 mm apart (the owner's ruler and
  // calipers, 12-21/22). Its X range from photos with a ruler, its front
  // end estimated. Drawing only: far under anything the head carries
  bedShelf: { x: [260, 280], y: [40, 194], top: -14, thick: 11, hole: [271.1, 104], screws: 45 },
  // Free around the sheet, measured the same days: the chamber wall at
  // least 32 mm past its +X edge; parts hung on the bed may reach 40 mm
  // under its top. The window's glass is 60 mm behind its back edge, where
  // this model has 69 (backStepGap and the 71 mm from the glass to the end
  // step, both from the docks' side): the sheet's back edge or one of those
  // is off by 9 mm, open
  // The carrier plate under the sheet reaches carrierX, a lip about 1.5 mm
  // past the sheet (the owner's photos, 12-21; it was estimated at 265); the
  // docked tools hang past it. Locating blocks stand around the sheet
  // (photos): one at its +X edge near the front corner, beside the low
  // vent (a top-down view of the dock side), two at its -X edge near the
  // corners; heights estimated high
  carrierX: 255.5,
  blocks: [
    { x: [254, 266], y: [11, 33], h: 6 },
    { x: [-16, -4], y: [10, 30], h: 6 },
    { x: [-16, -4], y: [224, 244], h: 6 },
  ],
});

const D = DIM;
/** Where the held tool's front is, from the nozzle */
export const TOOL_FRONT = D.plateU + D.toolDepth; // 22.9

/** In line with a dock: within this of its Y (assumed: Kiln's tool change runs at the dock's Y) */
export const DOCK_ALIGN_MM = 2;
/** At a dock (grip and release count there): within this of its X and Y */
export const AT_DOCK_MM = 1.5;
/** Collision checks every this many mm along a path */
export const SWEEP_MM = 0.5;

/**
 * Kiln OS's [creator5_dock_zone] keep_out areas (x_min, y_min, x_max,
 * y_max): every X/Y the model calls a collision must lie in one (tests).
 */
export const KILN_KEEP_OUT = Object.freeze([
  Object.freeze([256, -10, 400, 255]),
  Object.freeze([276, 240, 400, 270]),
]);

const box = (name, x0, x1, y0, y1, extra = {}) => ({ name, x0, x1, y0, y1, ...extra });
const overlap = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/** A tool's box with its nozzle at (x, y) */
function toolBox(name, x, y) {
  return box(name, x + D.plateU, x + TOOL_FRONT, y - D.toolWidth / 2, y + D.toolWidth / 2 + D.lever);
}

/**
 * The fixed bodies that stand in the carriage's way (X/Y; every height the
 * carriage moves at).
 * @param {{docked?: boolean[], docks?: number[][]}} [state]
 */
export function fixedBodies(state = {}) {
  const docks = state.docks || DOCKS;
  const docked = state.docked || docks.map(() => true);
  const out = [];
  docks.forEach(([dx, dy], i) => {
    if (docked[i]) out.push({ ...toolBox(`the docked T${i}`, dx, dy), dock: i, tool: true });
    const wallX = dx + TOOL_FRONT; // a docked tool's back is against the wall
    for (const s of [-1, 1])
      out.push(box(`dock ${i}'s pin`, wallX - D.pinLength, wallX, dy + s * D.pinV - 3, dy + s * D.pinV + 3, { dock: i, pin: true }));
    out.push(box(`dock ${i}'s back`, wallX, wallX + 50, dy - D.toolWidth / 2, dy + D.toolWidth / 2, { dock: i, back: true }));
  });
  const [, y0] = docks[0], [, y3] = docks[docks.length - 1];
  // The wall itself, behind the docked tools' backs, from step to step
  // (photos: one plate the docks are mounted on)
  const wallX = Math.min(...docks.map(([dx]) => dx)) + TOOL_FRONT;
  out.push(box('the dock wall', wallX, 400, y0 - D.toolWidth / 2, y3 + D.toolWidth / 2 + D.lever + D.backStepGap, { wall: true }));
  out.push(box("the dock wall's back step", D.stepX, 400, y3 + D.toolWidth / 2 + D.lever + D.backStepGap, 400));
  out.push(box("the dock wall's front step", D.stepX, 400, -400, y0 - D.toolWidth / 2 - D.stepGap));
  return out;
}

/**
 * The carriage's bodies with its reference (the nozzle) at (x, y): the
 * carriage itself, its fork, and the tool it holds.
 * @param {number} x
 * @param {number} y
 * @param {number} held  the tool on the carriage, -1: none
 */
export function movingBodies(x, y, held = -1) {
  const w = D.carriageWidth / 2;
  const out = [
    box('the carriage', x + D.plateU - 6, x + D.plateU, y - w, y + w), // its plate
    // its body behind the plate, at its widest (in line with a dock, nearer
    // the plate it would hit the next docked tool, and stock changes tools
    // fine)
    box("the carriage's body", x + D.plateU - D.carriageDepth, x + D.plateU - 6, y - D.bodyWidth / 2, y + D.bodyWidth / 2),
    box("the carriage's fork", x + D.plateU, x + D.plateU + D.forkLength, y - w, y + w, { fork: true }),
  ];
  // the held tool first: it is what a collision would name
  if (held >= 0) out.unshift({ ...toolBox(`T${held} on the carriage`, x, y), tool: true });
  return out;
}

/**
 * What the carriage at (x, y) hits in X/Y, or null.
 * @param {number} x
 * @param {number} y
 * @param {{held?: number, docked?: boolean[], docks?: number[][]}} [state]
 *   held: the tool on the carriage (-1: none); docked[i]: tool i is in its
 *   dock (default: every tool not held); docks: the dock positions
 * @returns {string|null}
 */
export function collision(x, y, state = {}) {
  const docks = state.docks || DOCKS;
  const held = state.held ?? -1;
  const docked = state.docked || docks.map((_, i) => i !== held);
  const aligned = docks.findIndex(([, dy]) => Math.abs(y - dy) <= DOCK_ALIGN_MM);
  const moving = movingBodies(x, y, held);
  for (const f of fixedBodies({ docked, docks })) {
    // In line with a dock the carriage meets it as designed: the empty
    // carriage slides its fork under that dock's tool and its plate onto
    // the tool's face; a held tool takes that dock's pins in its holes.
    // Past the dock's X it pushes into the wall.
    if (f.dock === aligned && aligned >= 0) {
      const dx = docks[aligned][0];
      if (x > dx + AT_DOCK_MM) return `past dock ${aligned}'s back (X ${dx})`;
      if (f.tool && held < 0) continue;
      if (f.pin || f.back) continue;
    }
    if (f.wall && aligned >= 0) {
      // in line with a dock its back is the wall's limit (above)
      continue;
    }
    for (const m of moving) if (overlap(m, f)) return `${m.name} hits ${f.name}`;
  }
  return null;
}

/** Whether (px, py) is over the sheet: its rectangle or a tab. */
export function onSheet(px, py) {
  const [sx0, sx1, sy0, sy1] = D.sheet;
  const e = D.sheetEdge;
  const x0 = sx0 - e, x1 = sx1 + e, y0 = sy0 - e, y1 = sy1 + e;
  if (px < x0 || px > x1) return false;
  if (py >= y0 && py <= y1) return true;
  const tab = (t, d) => d > 0 && d <= t.out && px >= t.x[0] + d && px <= t.x[1] - d;
  return tab(D.handle, y0 - py) || tab(D.guide, py - y1);
}

/**
 * What the bed hits with the carriage at (x, y) and the bed at Z (its top
 * Z mm below the probe pin's tip), or null. The lowest points: a held
 * tool's nozzle (drop below the pin), else the pin. Over the sheet the
 * bed's top is at -Z; the locating blocks stand their h higher.
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {{held?: number, drop?: number}} [state]
 */
export function bedCollision(x, y, z, state = {}) {
  const held = state.held ?? -1;
  const points = held >= 0
    ? [[`T${held}'s nozzle`, x, y, -(state.drop ?? D.drop)]]
    : [['the probe pin', x + D.pin[0], y + D.pin[1], 0]];
  for (const [name, px, py, h] of points) {
    if (onSheet(px, py) && h < -z) return `${name} into the bed (Z ${z.toFixed(2)})`;
    for (const b of D.blocks)
      if (px >= b.x[0] && px <= b.x[1] && py >= b.y[0] && py <= b.y[1] && h < -z + b.h)
        return `${name} into a locating block by the sheet (Z ${z.toFixed(2)})`;
  }
  return null;
}

/**
 * The first X/Y collision on the straight path from a to b, or null.
 * @param {number[]} a  [x, y]
 * @param {number[]} b  [x, y]
 * @param {object} [state]  as collision()
 * @returns {{at: number[], what: string}|null}
 */
export function pathCollision(a, b, state) {
  const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / SWEEP_MM));
  for (let k = 0; k <= steps; k++) {
    const x = a[0] + ((b[0] - a[0]) * k) / steps, y = a[1] + ((b[1] - a[1]) * k) / steps;
    const what = collision(x, y, state);
    if (what) return { at: [x, y], what };
  }
  return null;
}

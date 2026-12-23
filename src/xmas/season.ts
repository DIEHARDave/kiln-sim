// Christmas week, by the visitor's own clock: December 20 to 26, every
// year. ?xmas=1 shows it any day, ?xmas=0 never.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

export const FIRST_DAY = 20;
export const LAST_DAY = 26;

export function isChristmas(now: Date, param: string | null = null): boolean {
  if (param === '0') return false;
  if (param !== null) return true;
  return now.getMonth() === 11 && now.getDate() >= FIRST_DAY && now.getDate() <= LAST_DAY;
}

// Fetch a board's firmware image. The images aren't in the repository, and
// a dev server answers a missing file with the page itself (HTML, status
// 200), which would boot as garbage: say which file is missing instead.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

export async function loadFirmware(url: string): Promise<Uint8Array> {
  const r = await fetch(url);
  if (!r.ok || (r.headers.get('content-type') ?? '').startsWith('text/html')) {
    throw new Error(`no firmware image at ${url}: put it in public${url} (README, "Firmware images")`);
  }
  return new Uint8Array(await r.arrayBuffer());
}

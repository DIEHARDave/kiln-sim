// The stock host's removable media, on the Storage card: a USB stick, a
// microSD card, and the mainboard's microSD card (the MKS boot loader
// flashes Robin_nano35.bin off it at power on), with the printer's power
// switch, what the mainboard's flash holds and how the mainboard's data
// transfers go (emulated, or simulated for tools in the guest that ask).
// Libraries of their images live on the server
// (server/stock/media.py, through /stock-media/): made by type (a Kiln OS
// install stick, a Kiln OS first-boot card, blank ones), files added to a
// stick (uploaded from here, or a build from the server's build tree), put
// into the host board (server/stock/standin.py's QEMU) or taken out, and
// reset to the clean state they were made in. The host board runs the
// printer maker's system or what was installed over it, and that system
// mounts them as on the real printer; a card with a loader on it starts the
// board, as the T1's boot ROM tries the card first. Shown only when
// media.py answers.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

const API = '/stock-media';

type Kind = 'sticks' | 'cards' | 'mcucards';
const FAT: Kind[] = ['sticks', 'mcucards'];
interface StickFile { name: string; size: number | null }
interface Part { name: string; size: number }
interface Item {
  name: string; size: number; used: number; mtime: number;
  type: string | null; made: number | null; clean: boolean;
  files?: StickFile[]; free?: number | null;        // sticks, mainboard cards
  parts?: Part[]; loader?: boolean;                  // cards
}
interface ItemType { id: string; label: string; size_mb: number; note: string; files: string[]; missing: string[] }
interface KindState {
  items: Item[];
  inserted: { name: string | null; image: string; ro: boolean } | null;
  types: ItemType[];
  sizes_mb: number[];
}
interface Build { name: string; id: string; size: number; mtime: number }
interface Mainboard {
  running: boolean; standin: boolean; version: string | null;
  as_it_came: boolean; mtime: number;
}
type Transfers = 'emulated' | 'simulated';
interface Media {
  builds: Build[]; board: boolean; mainboard: Mainboard | null; transfers?: Transfers;
  kinds: Record<Kind, KindState>;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/;

// what differs between the two
const KINDS: Record<Kind, {
  label: string; one: string; put: string; take: string; ro: string; roHint: string;
  isIn: string; notIn: string; none: string; key: string; base: (t: ItemType) => string;
  on: string; def: string;
}> = {
  sticks: {
    label: 'USB stick', one: 'stick', put: 'Plug in', take: 'Pull out', ro: 'read-only',
    roHint: 'Plugged in read-only: the system can read it but not write to it',
    isIn: 'Plugged into the host board. Pulled out without unmounting, as a user pulls a stick',
    notIn: 'Not plugged in. Plugged in, the system on the host board mounts it as the printer does',
    none: 'No sticks yet: make one below', key: 'kiln-sim.stock-stick',
    base: (t) => (t.id === 'empty' ? 'Stick' : t.label.replace(/,/g, '').replace(/^Kiln OS install/, 'Kiln')),
    on: 'On the stick', def: 'kiln-settings',
  },
  cards: {
    label: 'microSD card', one: 'card', put: 'Put in', take: 'Take out', ro: 'lock switch',
    roHint: 'The card\'s write-protect switch: the system can read it but not write to it',
    isIn: 'In the host board\'s microSD slot. Taken out without unmounting, as a user pulls a card. '
      + 'The boot ROM looks at it at the next start',
    notIn: 'Not in the slot. In it, the T1\'s boot ROM tries it before the eMMC at every start',
    none: 'No cards yet: make one below', key: 'kiln-sim.stock-card',
    base: (t) => (t.id === 'blank' ? 'Blank card' : t.label),
    on: 'On the card', def: 'kiln-first-boot',
  },
  mcucards: {
    label: 'Mainboard microSD', one: 'card', put: 'Put in', take: 'Take out', ro: '',
    roHint: '',
    isIn: 'In the mainboard\'s microSD slot. Klipper\'s spi_flash writes to it over SPI; '
      + 'the boot loader flashes Robin_nano35.bin off it at the next power cycle',
    notIn: 'Not in the mainboard\'s slot. In it, the MKS boot loader flashes Robin_nano35.bin at power on',
    none: 'No mainboard cards yet: make one below', key: 'kiln-sim.stock-mcucard',
    base: (t) => (t.id === 'empty' ? 'Mainboard card' : `${t.label} card`),
    on: 'On the card', def: 'klipper',
  },
};

function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return 'folder';
  if (n < 1024) return `${n} B`;
  if (n < 1 << 20) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1 << 30) return `${(n / (1 << 20)).toFixed(1)} MB`;
  return `${(n / (1 << 30)).toFixed(1)} GB`;
}

async function call(method: string, path: string, body?: unknown): Promise<Media> {
  const r = await fetch(API + path, {
    method,
    cache: 'no-store',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({ error: `${r.status} ${r.statusText}` }));
  if (!r.ok || j.error) throw new Error(j.error ?? `${r.status}`);
  return j as Media;
}

/** A file up to a stick or mainboard card, with progress (fetch has none for uploads). */
function upload(k: Kind, item: string, file: File, progress: (done: number) => void): Promise<Media> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', `${API}/${k}/${encodeURIComponent(item)}/files/${encodeURIComponent(file.name)}`);
    x.upload.onprogress = (e) => progress(e.loaded);
    x.onload = () => {
      let j: Media & { error?: string };
      try { j = JSON.parse(x.responseText); } catch { reject(new Error(`${x.status}`)); return; }
      if (x.status !== 200 || j.error) reject(new Error(j.error ?? `${x.status}`)); else resolve(j);
    };
    x.onerror = () => reject(new Error('upload failed'));
    x.send(file);
  });
}

/** Whether the stock host's media service runs (so the rows can be shown). */
export async function stockMediaReady(): Promise<boolean> {
  try {
    await call('GET', '/media');
    return true;
  } catch {
    return false;
  }
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const button = (text: string, f: () => void, title = '') => {
  const b = el('button', 'set-button', text);
  b.type = 'button';
  if (title) b.title = title;
  b.addEventListener('click', f);
  return b;
};

/** The USB stick's, the microSD card's and the mainboard's rows, at the end of the card's body. */
export function stockMediaRows(body: HTMLElement): void {
  let media: Media | null = null;
  let busy = false;
  const views = (['sticks', 'cards', 'mcucards'] as Kind[]).map((k) => kindRows(k));
  views.push(mainboardRow(), transfersRow());

  async function act(f: () => Promise<void>, note: HTMLElement): Promise<boolean> {
    if (busy) return false;
    busy = true;
    note.textContent = 'Working…';
    render();
    let ok = true;
    try {
      await f();
      note.textContent = '';
    } catch (e) {
      note.textContent = String((e as Error).message ?? e);
      ok = false;
    } finally {
      busy = false;
      render();
    }
    return ok;
  }
  function render(): void {
    if (media) for (const v of views) v(media);
  }

  function kindRows(k: Kind): (m: Media) => void {
    const K = KINDS[k];
    let selected = localStorage.getItem(K.key) ?? '';
    let shown = selected; // the item the notes were written for
    const path = (...p: string[]) => `/${k}/${p.map(encodeURIComponent).join('/')}`;

    const row = el('div', 'set-row periph-stick');
    row.append(el('span', 'set-label', K.label));
    const box = el('div', 'periph-tagbox');
    const pick = el('select', 'periph-tag');
    pick.setAttribute('aria-label', K.label);
    const ro = el('label', 'periph-ro');
    ro.title = K.roHint;
    ro.hidden = !K.ro;
    const roBox = el('input');
    roBox.type = 'checkbox';
    ro.append(roBox, ` ${K.ro}`);
    const plug = button(K.put, () => void act(async () => {
      media = media?.kinds[k].inserted
        ? await call('POST', '/eject', { kind: k })
        : await call('POST', '/insert', { kind: k, name: selected, ro: roBox.checked });
    }, itemNote));
    box.append(pick, plug, ro);
    const note = el('small');
    row.append(box, note);

    // the selected one: what is on it, its clean state
    const itemRow = el('div', 'set-row periph-stick');
    itemRow.append(el('span', 'set-label', K.on));
    const list = el('ul', 'periph-files');
    const adders = el('div', 'periph-tagbox');
    const input = el('input');
    input.type = 'file';
    input.multiple = true;
    input.hidden = true;
    const addFiles = button('Add files…', () => input.click(), `Copy files from this computer onto the ${K.one}`);
    const buildPick = el('select', 'periph-tag');
    buildPick.setAttribute('aria-label', 'Build');
    const addBuild = button('Add', () => void act(async () => {
      const b = media?.builds.find((x) => x.id === buildPick.value);
      if (!b) return;
      media = await call('POST', `${path(selected, 'files', b.name)}?build=${encodeURIComponent(b.id)}`);
    }, itemNote), `Copy this file from the server onto the ${K.one}`);
    if (FAT.includes(k)) adders.append(addFiles, input, buildPick, addBuild);
    const reset = button('Reset to clean', () => {
      if (!confirm(`Put "${selected}" back as it was made? What was written to it since is erased.`)) return;
      void act(async () => {
        media = await call('POST', path(selected, 'reset'));
      }, itemNote).then((ok) => { if (ok) itemNote.textContent = 'Back in its clean state'; });
    }, `Erase what was written to the ${K.one} since its clean state`);
    const saveClean = button('Save as clean', () => void act(async () => {
      media = await call('POST', path(selected, 'clean'));
    }, itemNote).then((ok) => { if (ok) itemNote.textContent = 'Saved: Reset to clean comes back to this'; }),
    `Make the ${K.one} as it is now the state Reset to clean goes back to`);
    const remove = button(`Delete ${K.one}`, () => {
      if (!confirm(`Delete the ${K.one} "${selected}"?`)) return;
      void act(async () => {
        media = await call('DELETE', path(selected));
        selected = '';
      }, itemNote);
    });
    const keep = el('div', 'periph-tagbox');
    keep.append(reset, saveClean, remove);
    const itemNote = el('small');
    itemRow.append(list, adders, keep, itemNote);

    // a new one, by type
    const newRow = el('div', 'set-row periph-stick');
    newRow.append(el('span', 'set-label', `New ${K.one}`));
    const newBox = el('div', 'periph-tagbox');
    const newType = el('select', 'periph-tag');
    newType.setAttribute('aria-label', `New ${K.one} type`);
    const newName = el('input', 'periph-tag');
    newName.placeholder = 'Name';
    newName.maxLength = 64;
    newName.setAttribute('aria-label', `New ${K.one} name`);
    const newSize = el('select', 'periph-tag');
    newSize.setAttribute('aria-label', `New ${K.one} size`);
    const create = button('Make', () => {
      const name = newName.value.trim();
      if (!NAME.test(name)) {
        newNote.textContent = 'Letters, digits, ".", "_", "-" and spaces, at most 64';
        return;
      }
      void act(async () => {
        media = await call('POST', `/${k}`, { name, type: newType.value, size_mb: Number(newSize.value) });
        selected = name;
        newName.value = '';
        autoName = true;
        const inside = media.kinds[k].inserted;
        if (inside?.name) newNote.textContent = `Made "${name}": ${K.take.toLowerCase()} "${inside.name}" to ${K.put.toLowerCase()} this one`;
      }, newNote);
    });
    newBox.append(newType, newName, newSize, create);
    const newNote = el('small');
    newRow.append(newBox, newNote);
    // the name box follows the type and the library until someone types in it
    let autoName = true;
    newName.addEventListener('input', () => { autoName = !newName.value; });
    const nameFor = (t: ItemType) => {
      const base = K.base(t);
      const taken = new Set(media?.kinds[k].items.map((x) => x.name));
      let n = base.slice(0, 60);
      for (let i = 2; taken.has(n); i++) n = `${base.slice(0, 56)} ${i}`;
      return n;
    };
    const chosenType = () => media?.kinds[k].types.find((x) => x.id === newType.value);
    newType.addEventListener('change', () => {
      const t = chosenType();
      if (t) {
        newSize.value = String(t.size_mb);
        if (autoName || !newName.value) { newName.value = nameFor(t); autoName = true; }
      }
      newNote.textContent = '';
      render();
    });

    body.append(row, itemRow, newRow);

    input.addEventListener('change', () => {
      const files = [...(input.files ?? [])];
      input.value = '';
      if (!files.length) return;
      void act(async () => {
        for (const f of files) {
          if (!NAME.test(f.name)) throw new Error(`"${f.name}": rename it (letters, digits, ".", "_", "-" and spaces)`);
          media = await upload(k, selected, f, (done) => {
            itemNote.textContent = `Copying ${f.name}: ${bytes(done)} of ${bytes(f.size)}`;
          });
        }
      }, itemNote);
    });
    pick.addEventListener('change', () => {
      selected = pick.value;
      localStorage.setItem(K.key, selected);
      itemNote.textContent = '';
      render();
    });

    return (m: Media) => {
      const s = m.kinds[k];
      if (!s.items.some((x) => x.name === selected)) selected = s.inserted?.name ?? s.items[0]?.name ?? '';
      localStorage.setItem(K.key, selected);
      if (selected !== shown) { shown = selected; itemNote.textContent = ''; }
      const item = s.items.find((x) => x.name === selected) ?? null;
      const isIn = !!s.inserted && s.inserted.name === selected;

      pick.replaceChildren(...s.items.map((x) => new Option(
        `${x.name}${s.inserted?.name === x.name ? ' (in)' : ''}`, x.name)));
      pick.value = selected;
      // the picker stays free: the others can be changed while one is in
      const other = !!s.inserted && !isIn;
      pick.disabled = busy || !s.items.length;
      plug.textContent = other || !s.inserted ? K.put : K.take;
      plug.classList.toggle('on', isIn || (!!s.inserted && !s.inserted.name));
      // the mainboard's card goes in with or without the board running (standin.py puts it in at start)
      const ready = k === 'mcucards' ? !!m.mainboard : m.board;
      plug.disabled = busy || other || (!s.inserted && (!item || !ready));
      roBox.checked = s.inserted && !other ? s.inserted.ro : roBox.checked;
      roBox.disabled = busy || !!s.inserted;
      note.textContent = !ready ? (k === 'mcucards' ? 'No mainboard (mcu-flash.bin in STOCK_DIR)' : "The host board isn't running (server/stock/run.sh)")
        : other ? `"${s.inserted!.name}" is in: ${K.take.toLowerCase()} that one first`
          : s.inserted ? `${K.isIn}${s.inserted.ro ? ` (${K.ro})` : ''}${s.inserted.name ? '' : `: ${s.inserted.image} (not in the library)`}`
            : !s.items.length ? K.none : K.notIn;

      itemRow.hidden = !item;
      if (item) {
        const rows: HTMLLIElement[] = [];
        if (FAT.includes(k)) {
          for (const f of item.files ?? []) {
            const li = el('li');
            li.append(el('span', '', f.name), el('span', 'periph-size', bytes(f.size)));
            const x = button('×', () => void act(async () => {
              media = await call('DELETE', path(selected, 'files', f.name));
            }, itemNote), `Delete ${f.name} from the ${K.one}`);
            x.disabled = busy || isIn;
            li.append(x);
            rows.push(li);
          }
        } else {
          const li = el('li');
          li.append(el('span', '', item.loader ? 'Rockchip loader: the boot ROM starts from the card'
            : 'No loader: the boot ROM goes on to the eMMC'), el('span', 'periph-size', 'sector 64'), el('span'));
          rows.push(li);
          for (const p of item.parts ?? []) {
            const r = el('li');
            r.append(el('span', '', p.name), el('span', 'periph-size', bytes(p.size)), el('span'));
            rows.push(r);
          }
        }
        if (!rows.length) rows.push(el('li', 'periph-empty', 'Empty'));
        list.replaceChildren(...rows);
        const was = buildPick.value;
        buildPick.replaceChildren(...m.builds.map((b) => new Option(
          b.size ? `${b.name} (${bytes(b.size)}, ${new Date(b.mtime * 1000).toLocaleString()})` : `${b.name} (empty)`, b.id)));
        if (m.builds.some((b) => b.id === was)) buildPick.value = was;
        for (const b of [addFiles, addBuild, remove, saveClean]) b.disabled = busy || isIn;
        buildPick.disabled = busy || isIn || !m.builds.length;
        reset.disabled = busy || isIn || !item.clean;
        if (!busy && !itemNote.textContent) {
          itemNote.textContent = (isIn ? 'In the board: take it out to change it. ' : '')
            + `${s.types.find((t) => t.id === item.type)?.label ?? K.label}`
            + `${item.made ? `, made ${new Date(item.made * 1000).toLocaleString()}` : ''}`
            + (FAT.includes(k) ? `. ${bytes(item.free)} free of ${bytes(item.size)}` : `. ${bytes(item.size)}, ${bytes(item.used)} written`)
            + `${item.clean ? '' : '. No clean state yet (Save as clean)'}`;
        }
      }

      if (!newType.options.length) {
        newType.replaceChildren(...s.types.map((t) => new Option(t.label, t.id)));
        newType.value = s.types.find((t) => t.id === K.def && !t.missing.length)?.id
          ?? s.types[0].id;
        newSize.replaceChildren(...s.sizes_mb.map((mb) => new Option(mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`, String(mb))));
        newSize.value = String(chosenType()?.size_mb ?? s.sizes_mb[0]);
      }
      const t = chosenType();
      if (t && (autoName || !newName.value) && document.activeElement !== newName) {
        newName.value = nameFor(t);
        autoName = true;
      }
      for (const c of [newType, newName, newSize]) (c as HTMLInputElement).disabled = busy;
      create.disabled = busy || !t || t.missing.length > 0;
      if (!busy && !newNote.textContent && t) {
        newNote.textContent = t.missing.length
          ? `Needs ${t.missing.join(', ')} on the server (KS_STOCK_BUILDS): there is none`
          : `${t.note}. Made from the build there is now`;
      }
    };
  }

  /** What the mainboard's flash holds, and the printer's power switch. */
  function mainboardRow(): (m: Media) => void {
    const row = el('div', 'set-row periph-stick');
    row.append(el('span', 'set-label', 'Mainboard flash'));
    const box = el('div', 'periph-tagbox');
    const fw = el('span', 'periph-fw');
    const cycle = button('Power cycle', () => {
      if (!confirm('Turn the printer off and on? The system stops without shutting down, as at the power switch.')) return;
      void act(async () => {
        media = await call('POST', '/power-cycle');
      }, note).then((ok) => { if (ok) note.textContent = 'Power cycled: the mainboard\'s boot loader runs, then the system starts'; });
    }, 'Both boards lose power and start again: the boot loader looks at the mainboard\'s microSD card');
    const back = button('Back to as it came', () => {
      if (!confirm('Put the mainboard\'s flash back as the board came (its own firmware), and power cycle?')) return;
      void act(async () => {
        media = await call('POST', '/mcu-reset');
      }, note).then((ok) => { if (ok) note.textContent = 'The mainboard\'s flash is as it came; power cycled'; });
    }, 'The flash as the board came from the factory, then a power cycle');
    box.append(fw, cycle, back);
    const note = el('small');
    row.append(box, note);
    body.append(row);
    return (m: Media) => {
      const b = m.mainboard;
      row.hidden = !b;
      if (!b) return;
      fw.textContent = `Klipper ${b.version ?? '(no version found)'}${b.as_it_came ? ', as the board came' : ''}`;
      cycle.disabled = busy || !b.standin;
      back.disabled = busy || !b.standin || b.as_it_came;
      if (!busy && !note.textContent) {
        note.textContent = !b.standin ? "The stock host isn't running (server/stock/run.sh)"
          : !b.running ? 'The mainboard is starting'
            : `Written ${new Date(b.mtime * 1000).toLocaleString()}. The boot loader rewrites it from the mainboard's card at power on`;
      }
    };
  }

  /** How the mainboard's data transfers go: emulated (exact, the default) or
   * simulated (media.py's /mainboard/ calls, for tools in the guest that ask). */
  function transfersRow(): (m: Media) => void {
    const row = el('div', 'set-row periph-stick');
    row.append(el('span', 'set-label', 'Mainboard transfers'));
    const box = el('div', 'periph-tagbox');
    const pick = el('select', 'periph-tag');
    pick.setAttribute('aria-label', 'Mainboard transfers');
    for (const [v, t] of [['emulated', 'Emulated (exact)'], ['simulated', 'Simulated (fast)']]) {
      const o = el('option', '', t);
      o.value = v;
      pick.append(o);
    }
    const note = el('small');
    let failed = false;
    pick.addEventListener('change', () => {
      const mode = pick.value as Transfers;
      void act(async () => {
        media = await call('POST', '/transfers', { mode });
      }, note).then((ok) => { failed = !ok; render(); });
    });
    box.append(pick);
    row.append(box, note);
    body.append(row);
    return (m: Media) => {
      row.hidden = !m.mainboard;
      if (!m.mainboard) return;
      const mode = m.transfers ?? 'emulated';
      if (!busy) pick.value = mode;
      pick.disabled = busy;
      if (busy || failed) return;
      note.textContent = mode === 'simulated'
        ? 'Simulated: a tool in the system that asks the simulator (the device tree\'s /chosen/kiln-sim,media) '
          + 'gets the mainboard\'s flash and its card\'s files straight from here, in seconds, and the card and '
          + 'the board are left as the real transfer leaves them. Everything else runs as on the printer, the boot '
          + 'loader flashing from the card at power on too'
        : 'Emulated: reading the mainboard\'s flash goes over its serial link and card files go through the '
          + 'card\'s pins, as on the printer. The exact test, and slow: the whole flash takes about 25 minutes';
    };
  }

  // the guest's side can change too (another page, usb.sh): look again now and then
  const refresh = () => call('GET', '/media').then((m) => {
    if (!busy) { media = m; render(); }
  }, () => { /* media.py stopped: keep what is shown */ });
  void refresh();
  setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
}

// The stock host's USB stick, on the Peripherals card: a library of stick
// images on the server (server/stock/media.py, through /stock-media/), the
// files on each (uploaded from here, or a build from the server's build
// tree), and plugging one into the host board (server/stock/standin.py's
// QEMU) or pulling it out. The host board runs the printer maker's system or
// what was installed over it (Kiln OS from a stick, for one), and that
// system mounts the stick as on the real printer. Shown only when media.py
// answers.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

const API = '/stock-media';

interface StickFile { name: string; size: number | null }
interface Stick {
  name: string; size: number; mtime: number; files: StickFile[]; free: number | null;
  type: string | null; made: number | null; clean: boolean;
}
interface StickType { id: string; label: string; size_mb: number; note: string; files: string[]; missing: string[] }
interface Build { name: string; id: string; size: number; mtime: number }
interface Media {
  sticks: Stick[];
  plugged: { name: string | null; image: string; ro: boolean } | null;
  builds: Build[];
  sizes_mb: number[];
  types: StickType[];
  board: boolean;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/;

function bytes(n: number | null): string {
  if (n === null) return 'folder';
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

/** A file up to the stick, with progress (fetch has none for uploads). */
function upload(stick: string, file: File, progress: (done: number) => void): Promise<Media> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', `${API}/sticks/${encodeURIComponent(stick)}/files/${encodeURIComponent(file.name)}`);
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

/** The USB stick rows, at the end of the card's body. */
export function stockMediaRows(body: HTMLElement): void {
  let media: Media | null = null;
  let selected = localStorage.getItem('kiln-sim.stock-stick') ?? '';
  let busy = false;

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

  const row = el('div', 'set-row periph-stick');
  row.append(el('span', 'set-label', 'USB stick'));
  const box = el('div', 'periph-tagbox');
  const pick = el('select', 'periph-tag');
  pick.setAttribute('aria-label', 'USB stick');
  const ro = el('label', 'periph-ro');
  const roBox = el('input');
  roBox.type = 'checkbox';
  ro.append(roBox, ' read-only');
  const plug = button('Plug in', () => void act(async () => {
    media = media?.plugged
      ? await call('POST', '/eject')
      : await call('POST', '/insert', { name: selected, ro: roBox.checked });
  }));
  box.append(pick, plug, ro);
  const note = el('small');
  row.append(box, note);

  // the selected stick: its files, adding and removing them
  const filesRow = el('div', 'set-row periph-stick');
  filesRow.append(el('span', 'set-label', 'On the stick'));
  const list = el('ul', 'periph-files');
  const adders = el('div', 'periph-tagbox');
  const input = el('input');
  input.type = 'file';
  input.multiple = true;
  input.hidden = true;
  const addFiles = button('Add files…', () => input.click(), 'Copy files from this computer onto the stick');
  const buildPick = el('select', 'periph-tag');
  buildPick.setAttribute('aria-label', 'Build');
  const addBuild = button('Add', () => void act(async () => {
    const b = media?.builds.find((x) => x.id === buildPick.value);
    if (!b) return;
    media = await call('POST', `/sticks/${encodeURIComponent(selected)}/files/${encodeURIComponent(b.name)}?build=${encodeURIComponent(b.id)}`);
  }), 'Copy this file from the server onto the stick');
  const remove = button('Delete stick', () => {
    if (!confirm(`Delete the stick "${selected}" and the files on it?`)) return;
    void act(async () => {
      media = await call('DELETE', `/sticks/${encodeURIComponent(selected)}`);
      selected = '';
    });
  });
  const reset = button('Reset to clean', () => {
    if (!confirm(`Put "${selected}" back as it was made? What was written to it since (backups, logs, files) is erased.`)) return;
    void act(async () => {
      media = await call('POST', `/sticks/${encodeURIComponent(selected)}/reset`);
      filesNote.textContent = 'Back in its clean state';
    });
  }, 'Erase what was written to the stick since its clean state');
  const saveClean = button('Save as clean', () => void act(async () => {
    media = await call('POST', `/sticks/${encodeURIComponent(selected)}/clean`);
    filesNote.textContent = 'Saved: Reset to clean comes back to this';
  }), 'Make the stick as it is now the state Reset to clean goes back to');
  const keep = el('div', 'periph-tagbox');
  keep.append(reset, saveClean, remove);
  adders.append(addFiles, input, buildPick, addBuild);
  const filesNote = el('small');
  filesRow.append(list, adders, keep, filesNote);

  // a new stick
  const newRow = el('div', 'set-row periph-stick');
  newRow.append(el('span', 'set-label', 'New stick'));
  const newBox = el('div', 'periph-tagbox');
  const newType = el('select', 'periph-tag');
  newType.setAttribute('aria-label', 'New stick type');
  const newName = el('input', 'periph-tag');
  newName.placeholder = 'Name';
  newName.maxLength = 64;
  newName.setAttribute('aria-label', 'New stick name');
  const newSize = el('select', 'periph-tag');
  newSize.setAttribute('aria-label', 'New stick size');
  const create = button('Make', () => {
    const name = newName.value.trim();
    if (!NAME.test(name)) {
      newNote.textContent = 'Letters, digits, ".", "_", "-" and spaces, at most 64';
      return;
    }
    void act(async () => {
      media = await call('POST', '/sticks', { name, type: newType.value, size_mb: Number(newSize.value) });
      selected = name;
      newName.value = '';
    });
  });
  newBox.append(newType, newName, newSize, create);
  const newNote = el('small');
  const typeNote = () => {
    const t = media?.types.find((x) => x.id === newType.value);
    newNote.textContent = !t ? '' : t.missing.length
      ? `Needs ${t.missing.join(', ')} on the server (KS_STOCK_BUILDS): there is none`
      : `${t.note}. Made from the build there is now`;
    create.disabled = busy || !t || t.missing.length > 0;
  };
  newType.addEventListener('change', () => {
    const t = media?.types.find((x) => x.id === newType.value);
    if (t) {
      newSize.value = String(t.size_mb);
      if (autoName || !newName.value) { newName.value = nameFor(t); autoName = true; }
    }
    typeNote();
  });
  // the name box follows the type and the library until someone types in it
  let autoName = true;
  newName.addEventListener('input', () => { autoName = !newName.value; });
  // a name not taken yet: the type's, numbered
  const nameFor = (t: StickType) => {
    const base = t.id === 'empty' ? 'Stick' : t.label.replace(/,/g, '').replace(/^Kiln OS install/, 'Kiln');
    const taken = new Set(media?.sticks.map((x) => x.name));
    let n = base.slice(0, 60);
    for (let i = 2; taken.has(n); i++) n = `${base.slice(0, 56)} ${i}`;
    return n;
  };
  newRow.append(newBox, newNote);

  body.append(row, filesRow, newRow);

  input.addEventListener('change', () => {
    const files = [...(input.files ?? [])];
    input.value = '';
    if (!files.length) return;
    void act(async () => {
      for (const f of files) {
        if (!NAME.test(f.name)) throw new Error(`"${f.name}": rename it (letters, digits, ".", "_", "-" and spaces)`);
        media = await upload(selected, f, (done) => {
          filesNote.textContent = `Copying ${f.name}: ${bytes(done)} of ${bytes(f.size)}`;
        });
      }
    });
  });
  pick.addEventListener('change', () => {
    selected = pick.value;
    localStorage.setItem('kiln-sim.stock-stick', selected);
    render();
  });

  async function act(f: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    render();
    try {
      await f();
      filesNote.textContent = '';
    } catch (e) {
      filesNote.textContent = String((e as Error).message ?? e);
    } finally {
      busy = false;
      render();
    }
  }

  function render(): void {
    if (!media) return;
    const m = media;
    if (!m.sticks.some((s) => s.name === selected)) selected = m.plugged?.name ?? m.sticks[0]?.name ?? '';
    localStorage.setItem('kiln-sim.stock-stick', selected);
    const stick = m.sticks.find((s) => s.name === selected) ?? null;
    const isIn = !!m.plugged && m.plugged.name === selected;

    pick.replaceChildren(...m.sticks.map((s) => new Option(
      `${s.name}${m.plugged?.name === s.name ? ' (plugged in)' : ''}`, s.name)));
    pick.value = selected;
    pick.disabled = busy || !m.sticks.length || !!m.plugged;
    plug.textContent = m.plugged ? 'Pull out' : 'Plug in';
    plug.classList.toggle('on', !!m.plugged);
    plug.disabled = busy || (!m.plugged && (!stick || !m.board));
    roBox.checked = m.plugged ? m.plugged.ro : roBox.checked;
    roBox.disabled = busy || !!m.plugged;
    note.textContent = !m.board ? "The host board isn't running (server/stock/run.sh)"
      : m.plugged ? `Plugged into the host board${m.plugged.ro ? ', read-only' : ''}${m.plugged.name ? '' : `: ${m.plugged.image} (not in the library)`}. `
        + 'Pulled out without unmounting, as a user pulls a stick'
      : !m.sticks.length ? 'No sticks yet: make one below'
        : 'Not plugged in. Plugged in, the system on the host board mounts it as the printer does';

    filesRow.hidden = !stick;
    if (stick) {
      list.replaceChildren(...(stick.files.length ? stick.files.map((f) => {
        const li = el('li');
        li.append(el('span', '', f.name), el('span', 'periph-size', bytes(f.size)));
        const x = button('×', () => void act(async () => {
          media = await call('DELETE', `/sticks/${encodeURIComponent(selected)}/files/${encodeURIComponent(f.name)}`);
        }), `Delete ${f.name} from the stick`);
        x.disabled = busy || isIn;
        li.append(x);
        return li;
      }) : [el('li', 'periph-empty', 'Empty')]));
      const was = buildPick.value;
      buildPick.replaceChildren(...m.builds.map((b) => new Option(
        b.size ? `${b.name} (${bytes(b.size)}, ${new Date(b.mtime * 1000).toLocaleString()})` : `${b.name} (empty)`, b.id)));
      if (m.builds.some((b) => b.id === was)) buildPick.value = was;
      for (const b of [addFiles, addBuild, remove, saveClean]) b.disabled = busy || isIn;
      reset.disabled = busy || isIn || !stick.clean;
      buildPick.disabled = busy || isIn || !m.builds.length;
      if (!busy && !filesNote.textContent) {
        filesNote.textContent = isIn ? 'Pull it out to change its files'
          : `${m.types.find((t) => t.id === stick.type)?.label ?? 'Stick'}`
            + `${stick.made ? `, made ${new Date(stick.made * 1000).toLocaleString()}` : ''}`
            + `. ${bytes(stick.free)} free of ${bytes(stick.size)}`
            + `${stick.clean ? '' : '. No clean state yet (Save as clean)'}`;
      }
    }

    if (!newSize.options.length) {
      newSize.replaceChildren(...m.sizes_mb.map((mb) => new Option(mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`, String(mb))));
      newSize.value = String(m.sizes_mb.includes(4096) ? 4096 : m.sizes_mb[0]);
    }
    if (!newType.options.length) {
      newType.replaceChildren(...m.types.map((t) => new Option(t.label, t.id)));
      newType.value = m.types.find((t) => t.id === 'kiln-settings' && !t.missing.length)?.id ?? 'empty';
      newType.dispatchEvent(new Event('change'));
    }
    for (const c of [newType, newName, newSize]) (c as HTMLInputElement).disabled = busy;
    const t = m.types.find((x) => x.id === newType.value);
    if (t && (autoName || !newName.value) && document.activeElement !== newName) {
      newName.value = nameFor(t);
      autoName = true;
    }
    typeNote();
  }

  // the guest's side can change too (another page, usb.sh): look again now and then
  const refresh = () => call('GET', '/media').then((m) => {
    if (!busy) { media = m; render(); }
  }, () => { note.textContent = 'The stock host\'s media service stopped (server/stock/media.py)'; });
  void refresh();
  setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
}

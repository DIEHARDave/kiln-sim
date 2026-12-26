// A Creator 5 board as Klipper's own MCU code in WebAssembly (mcu/,
// src/mcu/wasm/<board>.mjs): the same interface as KilnBoard (QEMU), so
// klippyhost.js and world.js drive either. It runs on the thread that
// uses it (no SharedArrayBuffer): resume() grants it time, and it runs
// until it reaches that time or has bytes for the host, then parks
// (Asyncify yields to JavaScript). Plain JS, for the page and for Node.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

export const EV_GPIO_LEVEL = 1; // as KilnBoard's records: [t, type, port, pin, value]
export const EV_PWM = 10;       // a hardware PWM's duty (0..PWM_MAX)

const BUF = 65536, EVBUF = 8192;

export class WasmBoard {
  /**
   * @param {object} o
   * @param {Function} o.factory  the board's Emscripten module factory (<board>.mjs's default export)
   * @param {object} o.dict  the board's data dictionary (<board>.dict, parsed)
   * @param {WebAssembly.Module} [o.module]  <board>.wasm compiled (else the factory fetches it)
   * @param {string} [o.name]
   * @param {(s: string) => void} [o.log]
   */
  static async create({ factory, dict, module, name = 'mcu', log = () => {} }) {
    const b = new WasmBoard(factory, dict, module, name, log);
    await b._boot();
    return b;
  }

  constructor(factory, dict, module, name, log) {
    this.factory = factory;
    this.dict = dict;
    this.module = module;
    this.name = name;
    this.log = log;
    this.freq = dict.config.CLOCK_FREQ;
    this.adcMax = dict.config.ADC_MAX ?? 4095;
    this.pwmMax = dict.config.PWM_MAX ?? 0;
    this.offsetNs = 0;   // the host's time at this instance's clock 0 (resets restart the clock)
    this.parkNs = 0;
    this.seq = 0;        // parks so far
    this.waiters = [];
    this.tx = [];
    this.lost = 0;
    this.memo = new Map(); // inputs set, for after a reset
  }

  async _boot() {
    const self = this;
    let wake = null;
    const opts = {
      wasmWait: () => new Promise((r) => { wake = r; self._parked(); }),
      // the board's reset line (Klipper's reset command): a fresh instance
      wasmReset: () => { self._reset(); return new Promise(() => {}); },
      print: (s) => this.log(s),
      printErr: (s) => this.log(s),
    };
    if (this.module) {
      opts.instantiateWasm = (imports, done) => {
        WebAssembly.instantiate(this.module, imports).then((inst) => done(inst));
        return {};
      };
    }
    const M = await this.factory(opts);
    this.M = M;
    this.buf = M._malloc(BUF);
    this.evbuf = M._malloc(EVBUF * 24);
    this.wake = () => { const w = wake; wake = null; if (w) w(); };
    for (const [pin, v] of this.memo) {
      if (v.analog) M._wasm_set_adc(pin, v.value);
      else M._wasm_set_input(pin, v.value);
    }
    if (this.plantModel) M._wasm_plant_model?.(1);
    M._wasm_main(); // runs to its first park
  }

  _now() {
    return this.offsetNs + (this.M._wasm_now() / this.freq) * 1e9;
  }

  _parked() {
    const M = this.M;
    for (;;) {
      const n = M._wasm_tx(this.buf, BUF);
      if (!n) break;
      this.tx.push(M.HEAPU8.slice(this.buf, this.buf + n));
    }
    this.parkNs = this._now();
    this.seq++;
    for (const w of this.waiters.splice(0)) w(this.seq);
  }

  _reset() {
    const at = this.parkNs = this._now();
    this.log(`${this.name}: reset`);
    this.resetting = (async () => {
      this.offsetNs = at;
      this.tx = [];
      await this._boot();
      this.resetting = null;
    })();
  }

  setFlag() {}

  /** The board's bytes out since the last call */
  readTx() {
    if (!this.tx.length) return new Uint8Array(0);
    const n = this.tx.reduce((a, c) => a + c.length, 0);
    const out = new Uint8Array(n);
    let o = 0;
    for (const c of this.tx) { out.set(c, o); o += c.length; }
    this.tx = [];
    return out;
  }
  txPending() { return this.tx.length > 0; }

  /** Bytes in to the board; returns how many fitted */
  writeRx(bytes) {
    if (this.resetting) return 0;
    const n = Math.min(bytes.length, BUF);
    this.M.HEAPU8.set(bytes.subarray(0, n), this.buf);
    return this.M._wasm_rx(this.buf, n);
  }

  /** The output events since the last call: [t (s), type, port, pin, value] */
  readEvents(max = Infinity) {
    const M = this.M, out = [];
    while (out.length < max) {
      const n = M._wasm_events(this.evbuf, Math.min(EVBUF, max - out.length));
      if (!n) break;
      const ev = M.HEAPF64.subarray(this.evbuf >> 3, (this.evbuf >> 3) + 3 * n);
      for (let i = 0; i < n; i++) {
        const t = (this.offsetNs + (ev[3 * i] / this.freq) * 1e9) / 1e9;
        const pin = ev[3 * i + 1], v = ev[3 * i + 2];
        if (v >= 0x80000000) out.push([t, EV_PWM, pin >> 4, pin & 15, v - 0x80000000]);
        else out.push([t, EV_GPIO_LEVEL, pin >> 4, pin & 15, v]);
      }
    }
    return out;
  }
  eventsLost() { return this.M._wasm_events_lost(); }

  parkSeq() { return this.seq; }
  /** Resolves once the board has parked after park number `seq` */
  parked(seq) {
    if (this.seq !== seq) return Promise.resolve(this.seq);
    return new Promise((r) => this.waiters.push(r));
  }
  /** Where the board parked (ns of the host's time) */
  parkTime() { return this.parkNs; }
  /** Let a parked board run to `untilNs` */
  resume(untilNs) {
    if (this.resetting) {
      // a reset takes no time: the fresh instance parks at once
      this.resetting.then(() => this.resume(untilNs));
      return;
    }
    // to the tick at or after untilNs: the host asked for that time
    const ticks = Math.ceil(((untilNs - this.offsetNs) / 1e9) * this.freq);
    this.M._wasm_grant(ticks);
    if (untilNs <= this.parkNs) {
      // nothing to run: parked where it is
      this.seq++;
      const s = this.seq;
      queueMicrotask(() => { for (const w of this.waiters.splice(0)) w(s); });
      return;
    }
    this.wake();
  }

  /** Drive an input pin (port 0 = A) to a level, as a switch or sensor would */
  setInput(port, pin, level) {
    const p = port * 16 + pin, v = level ? 1 : 0;
    this.memo.set(p, { value: v });
    this.M._wasm_set_input(p, v);
    return true;
  }

  /** Set an analog input's level (0-65535 of the supply) */
  setAnalog(port, pin, level) {
    const p = port * 16 + pin, v = Math.round((Math.min(65535, Math.max(0, level)) / 65535) * this.adcMax);
    this.memo.set(p, { analog: true, value: v });
    this.M._wasm_set_adc(p, v);
    return true;
  }

  /** The toolhead's probe oscillator (Hz), on its frequency counter */
  setFrequency(hz) {
    this.M._wasm_set_freq?.(hz);
  }

  /** The acceleration an ADXL345 board's chip feels (LSB at full resolution, sim_adxl345.c) */
  setAccel(x, y, z) {
    this.M._wasm_set_accel?.(x, y, z);
  }

  /** Reset the board (its reset line pulled) */
  reset() {
    if (!this.resetting) this._reset();
    return true;
  }

  /** The main board's motor angles (rad): its motor model's rotors */
  /** The motors' plant: Kiln's model (true, for tests) or the fast one (false, the default) */
  setPlantModel(on) {
    this.plantModel = !!on;
    this.M._wasm_plant_model?.(on ? 1 : 0);
  }

  motorAngles() {
    const M = this.M;
    return M._wasm_motor_angle ? [0, 1, 2].map((c) => M._wasm_motor_angle(c)) : [0, 0, 0];
  }
}

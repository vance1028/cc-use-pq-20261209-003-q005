import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { join } from 'node:path';
import { encodeFrame, UINT32 } from './frame.js';

const WINDOW_ORIGIN = 1_795_000_000_000;
const image = 1;
const layout = Object.freeze({
  request: 0x14,
  picture: 0x34,
  assist: 0x78,
  underrun: 0xa8,
  restore: 0xd0,
  stop: 0xf4
});

class Controller {
  #device;
  #seq = 0;
  #tick;
  #base;
  #frames = [];
  #wallMs = WINDOW_ORIGIN;
  #loaded = false;
  #running = false;

  constructor(device, tick, base) {
    this.#device = device;
    this.#tick = tick;
    this.#base = base;
  }

  #record(kind, payload = {}) {
    this.#frames.push(encodeFrame({
      kind, device: this.#device, seq: this.#seq++, tick: this.#tick, ...payload
    }));
  }

  #clock() {
    this.#record('clock', { wallMs: this.#wallMs });
  }

  boot() {
    this.#record('boot', { epoch: 1 });
    this.#clock();
    this.#record('load', { image, base: this.#base, span: 0x100, generation: 1 });
    this.#loaded = true;
  }

  async advance(duration) {
    await setImmediate();
    this.#wallMs += duration;
    this.#tick = (this.#tick + duration) % (UINT32 + 1);
    this.#record('heartbeat');
  }

  signal(label, value = 0) {
    if (!this.#loaded || !Object.hasOwn(layout, label)) throw new Error('controller has no such cue');
    if (label === 'request') {
      if (this.#running) throw new Error('screening already running');
      this.#running = true;
    } else if (!this.#running) {
      throw new Error('screening has no active request');
    }
    this.#record('sample', { pc: this.#base + layout[label], value });
    if (label === 'stop') this.#running = false;
  }

  end() {
    if (this.#running) throw new Error('controller must stop before unloading');
    this.#record('unload', { generation: 1 });
    this.#loaded = false;
    this.#clock();
    return this.#frames;
  }
}

export const DEMO_ORIGIN = WINDOW_ORIGIN;

export async function trainingCapture(profile = 'incident') {
  if (!['incident', 'clear', 'incomplete'].includes(profile)) throw new Error('unknown capture profile');
  const city = new Controller(1, UINT32 - 22, 0x101000);
  const hill = new Controller(2, 912, 0x241000);
  city.boot();
  hill.boot();
  await city.advance(30);
  city.signal('request');
  await city.advance(25);
  city.signal('picture');
  await city.advance(9);
  if (profile !== 'incomplete') city.signal('assist');
  if (profile === 'incident') {
    await city.advance(12);
    city.signal('underrun', 7);
    await city.advance(22);
    city.signal('restore');
  }
  await city.advance(profile === 'incident' ? 32 : 66);
  city.signal('stop');
  await hill.advance(25);
  hill.signal('request');
  await hill.advance(13);
  hill.signal('picture');
  await hill.advance(15);
  hill.signal('assist');
  await hill.advance(77);
  hill.signal('stop');
  await city.advance(10);
  await hill.advance(10);
  const lanes = [city.end(), hill.end()];
  const merged = [];
  for (let i = 0; i < Math.max(...lanes.map(lane => lane.length)); i++) {
    for (const lane of lanes) if (lane[i]) merged.push(lane[i]);
  }
  if (profile === 'incomplete') {
    const frame = merged.find(bytes => bytes.readUInt32LE(12) === 1 && bytes.readUInt32LE(8) === 6);
    frame[21] ^= 0x10;
  }
  return merged;
}

export async function writeTrainingCapture(path, profile) {
  const frames = await trainingCapture(profile);
  const output = createWriteStream(path, { flags: 'wx' });
  const finished = once(output, 'close');
  try {
    for (const frame of frames) {
      if (!output.write(frame)) await once(output, 'drain');
    }
    output.end();
    await finished;
  } catch (error) {
    output.destroy();
    await finished.catch(() => {});
    throw error;
  }
}

const HANDOFF_TOLERANCE_MS = 5;

class Recorder {
  #device;
  #tick;
  #base;
  #seq = 0;
  #frames = [];
  #wallMs;
  #dropAll = false;
  #generation = 1;

  constructor(device, tick, base, origin) {
    this.#device = device;
    this.#tick = tick;
    this.#base = base;
    this.#wallMs = origin;
  }

  get frames() {
    return this.#frames;
  }

  #emit(record) {
    this.#frames.push(encodeFrame({
      ...record, device: this.#device, seq: this.#seq, tick: this.#tick
    }));
    this.#seq++;
  }

  // A dropped write still consumed a device sequence number: the surviving
  // frames after recovery show a real sequence gap, which is the evidence of
  // the primary's write failure.
  #record(kind, payload = {}) {
    if (this.#dropAll) {
      this.#seq++;
      return;
    }
    this.#emit({ kind, ...payload });
  }

  startDropAll() {
    this.#dropAll = true;
  }

  stopDrop() {
    this.#dropAll = false;
  }

  #advance(duration) {
    this.#wallMs += duration;
    this.#tick = (this.#tick + duration) % (UINT32 + 1);
    this.#record('heartbeat');
  }

  boot() {
    this.#emit({ kind: 'boot', epoch: 1 });
    this.#clock();
    this.#emit({ kind: 'load', image, base: this.#base, span: 0x100, generation: 1 });
  }

  #clock() {
    this.#record('clock', { wallMs: this.#wallMs });
  }

  anchor(duration) {
    this.#advance(duration);
    this.#clock();
  }

  // Emit a clock anchor at the current wall instant without advancing time.
  clock() {
    this.#clock();
  }

  cue(label, value = 0) {
    this.#record('sample', { pc: this.#base + layout[label], value });
  }

  reload() {
    // The unload closing the dropped generation was itself lost in the write
    // failure, so retire it explicitly before installing the replacement map.
    this.#emit({ kind: 'unload', generation: this.#generation });
    this.#generation = 2;
    this.#emit({ kind: 'load', image, base: this.#base, span: 0x100, generation: this.#generation });
  }

  end() {
    this.#emit({ kind: 'unload', generation: this.#generation });
    this.#clock();
    return this.#frames;
  }
}

// Two recorders follow one controller. Each recorder owns its device number and
// sequence space; identical wall times are independent witness positions of the
// same physical action. The primary loses a write window (a sequence gap); the
// backup keeps capturing. Near the handover the two sides give mutually
// exclusive testimony about the same instant.
export function trainingHandoff() {
  const origin = WINDOW_ORIGIN;
  const primary = new Recorder(11, 4_000, 0x301000, origin);
  const backup = new Recorder(12, 90_000, 0x301000, origin);
  primary.boot();
  backup.boot();
  // t = 10: request witnessed by both recorders.
  primary.anchor(10);
  backup.anchor(10);
  primary.cue('request');
  backup.cue('request');
  // t = 30: picture witnessed by both recorders.
  primary.anchor(20);
  backup.anchor(20);
  primary.cue('picture');
  backup.cue('picture');
  // Primary write failure: every primary frame written in this window is lost,
  // but the device still advances its sequence number and clock. The surviving
  // frames therefore carry a real sequence gap. The backup keeps capturing.
  primary.startDropAll();
  primary.anchor(10);
  backup.anchor(10);
  backup.cue('underrun', 7);
  primary.anchor(20);
  backup.anchor(20);
  backup.cue('restore');
  // Primary recovers at the same wall instant (t = 60): retire the dropped
  // mapping, install a fresh generation and re-anchor the clock so coverage
  // resumes here rather than bridging the lost window.
  primary.stopDrop();
  primary.reload();
  primary.clock();
  primary.anchor(30);
  backup.anchor(30);
  // t = 90: mutually exclusive identity claims at the same instant.
  primary.cue('assist');
  backup.cue('stop');
  // t = 110: only the primary records the closing stop.
  primary.anchor(20);
  backup.anchor(20);
  primary.cue('stop');
  primary.anchor(10);
  backup.anchor(10);
  primary.end();
  backup.end();
  return {
    toleranceMs: HANDOFF_TOLERANCE_MS,
    primary: Buffer.concat(primary.frames),
    backup: Buffer.concat(backup.frames)
  };
}

export async function writeTrainingHandoff(directory, prefix) {
  const { primary, backup } = trainingHandoff();
  const primaryPath = join(directory, `${prefix}.primary.lux`);
  const backupPath = join(directory, `${prefix}.backup.lux`);
  await Promise.all([writeBytes(primaryPath, primary), writeBytes(backupPath, backup)]);
  return { primary: primaryPath, backup: backupPath };
}

async function writeBytes(path, bytes) {
  const output = createWriteStream(path, { flags: 'wx' });
  const finished = once(output, 'close');
  try {
    if (!output.write(bytes)) await once(output, 'drain');
    output.end();
    await finished;
  } catch (error) {
    output.destroy();
    await finished.catch(() => {});
    throw error;
  }
}

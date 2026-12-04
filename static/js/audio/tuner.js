// Backline — tuner. Mic pitch detection via normalized autocorrelation (MPM-style).
// No external assets; the detection function is pure and exported for headless testing.
//
// Contract (SPEC.md §Audio modules contract + parent addendum, matched to views/player.js):
//   import { Tuner, nearestNote, detectPitch } from './audio/tuner.js';
//   const t = new Tuner();
//   t.on('pitch', (freq, noteName, cents, confidence) => {})  // noteName "E4" style,
//                                                             // cents -50..+50 vs nearest note
//   t.on('level', rms => {})          // raw mic RMS — "is someone playing" indicator
//   await t.start();                  // rejects when the mic is unavailable (catch → degrade)
//   t.stop();
//
//   nearestNote(freq) -> "A4" | null   // A4 = 440 Hz
//   detectPitch(buffer, sampleRate) -> Hz | 0   // pure function, no WebAudio needed
//   detectPitchInfo(buffer, sampleRate) -> { freq, conf, rms }  // detailed variant
//   noteToFreq("E2") -> Hz             // inverse helper (used by the demo page)
//
// detectPitch: returns 0 for silence and noise (normalized-correlation peak below
// CONF_FLOOR). The value is amplitude-independent, so quiet but clean playing is
// detected. Buffer must be >= 2*sampleRate/60 samples (2048 is enough at 44.1k);
// the Tuner class feeds it 4096-sample frames from a ScriptProcessorNode.

const A4 = 440;
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const MIN_FREQ = 60;    // below E2 (82.4) with headroom for drop tunings
const MAX_FREQ = 1300;  // above the 1st string/harmonics a practice tuner needs
const SILENCE_RMS = 1e-4;
const CONF_FLOOR = 0.5; // normalized-ACF peak below this counts as unpitched

// ---------------------------------------------------------------- note helpers

function midiName(m) {
  return NOTE_NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
}

/** Note-info for a frequency: { note: "A4", midi, cents, target } — cents -50..+50. */
export function noteInfo(freq) {
  const f = Number(freq);
  if (!Number.isFinite(f) || f <= 0) return null;
  const midiFloat = 69 + 12 * Math.log2(f / A4);
  const midi = Math.round(midiFloat);
  return {
    note: midiName(midi),
    midi,
    cents: Math.round((midiFloat - midi) * 100),
    target: A4 * Math.pow(2, (midi - 69) / 12),
  };
}

/** Nearest equal-tempered note name ("E2".."E4" style), or null for bad input. */
export function nearestNote(freq) {
  const info = noteInfo(freq);
  return info ? info.note : null;
}

/** Inverse of nearestNote: "A4" | "C#3" | "Eb2" -> Hz, or null. */
export function noteToFreq(note) {
  const m = /^ *([A-G])([#b]?)(-?\d+) *$/.exec(String(note));
  if (!m) return null;
  const semis = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1]]
    + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);
  const midi = (parseInt(m[3], 10) + 1) * 12 + semis;
  return A4 * Math.pow(2, (midi - 69) / 12);
}

// ------------------------------------------------------------ pitch detection

/** Pure pitch detection: frequency in Hz, or 0 when no confident pitch is present. */
export function detectPitch(buffer, sampleRate) {
  return detectPitchInfo(buffer, sampleRate).freq;
}

/** Detailed variant: { freq, conf, rms }. freq = 0 when unpitched/silent. */
export function detectPitchInfo(buffer, sampleRate) {
  const N = buffer.length;
  if (N < 128) return { freq: 0, conf: 0, rms: 0 };

  // DC removal + RMS (a DC offset poisons the correlation)
  let mean = 0;
  for (let i = 0; i < N; i++) mean += buffer[i];
  mean /= N;
  const x = new Float32Array(N);
  let sum2 = 0;
  for (let i = 0; i < N; i++) {
    const v = buffer[i] - mean;
    x[i] = v;
    sum2 += v * v;
  }
  const rms = Math.sqrt(sum2 / N);
  if (rms < SILENCE_RMS) return { freq: 0, conf: 0, rms };

  const minLag = Math.max(2, Math.floor(sampleRate / MAX_FREQ));
  const maxLag = Math.min(Math.floor(sampleRate / MIN_FREQ), N >> 1);
  if (maxLag - minLag < 4) return { freq: 0, conf: 0, rms }; // buffer too short

  // prefix energies e[i] = sum(x[0..i)^2) for O(1) per-lag normalization
  const e = new Float64Array(N + 1);
  for (let i = 0; i < N; i++) e[i + 1] = e[i] + x[i] * x[i];

  // normalized autocorrelation over lags 1..maxLag (peaks need both neighbours)
  const nsdf = new Float64Array(maxLag + 2);
  for (let lag = 1; lag <= maxLag; lag++) {
    let ac = 0;
    const m = N - lag;
    for (let i = 0; i < m; i++) ac += x[i] * x[i + lag];
    const norm = Math.sqrt((e[m] - e[0]) * (e[N] - e[lag]));
    nsdf[lag] = norm > 0 ? ac / norm : 0;
  }

  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag++) if (nsdf[lag] > best) best = nsdf[lag];
  if (best < CONF_FLOOR) return { freq: 0, conf: best, rms }; // silence or noise

  // McLeod pitch method peak picking: first local max >= 90% of the global max.
  // Taking the FIRST (smallest lag) qualifying peak avoids sub-harmonic (octave-down)
  // errors; at lags below the true period self-similarity is poor for real tones.
  const thresh = 0.9 * best;
  let tau = -1;
  for (let lag = Math.max(2, minLag); lag < maxLag; lag++) {
    if (nsdf[lag] >= thresh && nsdf[lag] >= nsdf[lag - 1] && nsdf[lag] >= nsdf[lag + 1]) {
      tau = lag;
      break;
    }
  }
  if (tau < 0) return { freq: 0, conf: best, rms };

  // parabolic interpolation for a sub-sample period
  const y0 = nsdf[tau - 1], y1 = nsdf[tau], y2 = nsdf[tau + 1];
  const denom = y0 + y2 - 2 * y1;
  let shift = denom !== 0 ? (y0 - y2) / (2 * denom) : 0;
  if (!Number.isFinite(shift)) shift = 0;
  shift = Math.max(-0.5, Math.min(0.5, shift));
  const freq = sampleRate / (tau + shift);
  if (!Number.isFinite(freq) || freq < MIN_FREQ || freq > MAX_FREQ) {
    return { freq: 0, conf: best, rms };
  }
  return { freq, conf: Math.min(1, Math.max(0, nsdf[tau])), rms };
}

// ------------------------------------------------------------------- Tuner

export class Tuner {
  constructor(opts = {}) {
    this.minConf = opts.minConf || 0;  // gate pitch events on confidence (0 = emit all)
    this.sampleRate = null;            // live input sample rate (set once frames flow)
    this._ctx = null;
    this._stream = null;
    this._src = null;
    this._proc = null;
    this._mute = null;
    this._gen = 0;                     // start/stop generation token
    this._running = false;
    this._handlers = { pitch: [], level: [], error: [] };
  }

  /** Register an event handler: on('pitch'|'level'|'error', fn). Chainable. */
  on(event, fn) {
    if (!(event in this._handlers)) throw new Error(`Tuner.on: unknown event "${event}" (pitch|level|error)`);
    if (typeof fn === 'function') this._handlers[event].push(fn);
    return this;
  }

  _emit(event, ...args) {
    for (const fn of [...this._handlers[event]]) {
      try { fn(...args); } catch (e) { console.error(`Tuner "${event}" handler failed:`, e); }
    }
  }

  /** Start listening on the microphone. Rejects (and emits 'error') when no mic. */
  async start() {
    if (this._running) return this;
    const gen = ++this._gen;
    if (!navigator.mediaDevices?.getUserMedia) {
      const err = new Error('Microphone API unavailable in this browser');
      this._emit('error', err);
      throw err;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
    } catch (e) {
      const err = new Error('Microphone unavailable: ' + (e && e.message ? e.message : e));
      this._emit('error', err);
      throw err;
    }
    if (gen !== this._gen) { // stop() was called while the permission prompt was open
      for (const t of stream.getTracks()) { try { t.stop(); } catch {} }
      return this;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = (this._ctx && this._ctx.state !== 'closed') ? this._ctx : new AC();
    this._ctx = ctx;
    if (ctx.state === 'suspended') {
      try { await Promise.race([ctx.resume(), new Promise(r => setTimeout(r, 250))]); } catch {}
    }
    this._stream = stream;
    this._src = ctx.createMediaStreamSource(stream);
    this._proc = ctx.createScriptProcessor(4096, 1, 1);
    this._mute = ctx.createGain();
    this._mute.gain.value = 0; // never monitor the mic back to the speakers
    this._src.connect(this._proc);
    this._proc.connect(this._mute);
    this._mute.connect(ctx.destination);
    this._proc.onaudioprocess = ev => this._frame(ev);
    this._running = true;
    return this;
  }

  _frame(ev) {
    if (!this._running) return;
    const buf = ev.inputBuffer.getChannelData(0);
    const sr = ev.inputBuffer.sampleRate;
    this.sampleRate = sr;
    const info = detectPitchInfo(buf, sr);
    this._emit('level', info.rms);
    if (info.freq > 0 && info.conf >= this.minConf) {
      const ni = noteInfo(info.freq);
      if (ni) this._emit('pitch', info.freq, ni.note, ni.cents, info.conf);
    }
  }

  /** Stop listening and release the mic + AudioContext. Safe to call any time. */
  stop() {
    this._gen++;
    this._running = false;
    if (this._proc) { this._proc.onaudioprocess = null; try { this._proc.disconnect(); } catch {} this._proc = null; }
    if (this._src) { try { this._src.disconnect(); } catch {} this._src = null; }
    if (this._mute) { try { this._mute.disconnect(); } catch {} this._mute = null; }
    if (this._stream) {
      for (const t of this._stream.getTracks()) { try { t.stop(); } catch {} }
      this._stream = null;
    }
    if (this._ctx && this._ctx.state !== 'closed') {
      const c = this._ctx;
      setTimeout(() => { try { c.close().catch(() => {}); } catch {} }, 0);
      this._ctx = null;
    }
  }
}

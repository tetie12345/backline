// Backline — metronome. Pure Web Audio (OscillatorNode clicks), no external assets.
//
// Contract (SPEC.md §Audio modules contract + parent addendum, matched to views/player.js):
//   import { Metronome } from './audio/metronome.js';
//   const m = new Metronome(bpm);
//   m.onTick(cb)                    // cb(beatIndex, totalBeats, isDownbeat) per click
//   m.start({ bars }) -> Promise    // count-in; resolves when the count-in finishes
//   m.start({ bars: 0, loop: true }) -> Promise   // endless beats; ended by stop()
//   m.playBar(bpm, bars)            // one-shot clicks, accent on beat 1, works during a song
//   m.stop()                        // silences everything, resolves the pending promise
//
// Semantics:
// - A bar has `beatsPerBar` beats (default 4, i.e. 4/4). Count-in fires ticks for
//   i = 0 .. bars*4-1 with total = bars*4; isDownbeat is true on beat 1 of each bar.
// - The promise NEVER rejects for stop()/restart — stop() resolves it early.
//   It only rejects if the AudioContext cannot be created.
// - `label: true` (optional, default false) appends one final "go" cue: an extra
//   accented click plus one tick with beatIndex === totalBeats and isDownbeat ===
//   true, exactly on the downbeat the count-in hands over. It does not delay the
//   promise. (views/player.js displays `bars*4 - i`, so label stays off by default.)
// - Click sounds are sample-accurate (scheduled on the AudioContext clock).
//   Tick callbacks ride a hybrid clock: a silent oscillator's `onended` (audio
//   thread, punctual even in background tabs) races a wall-clock setTimeout
//   (works while the context is suspended) — first to fire wins.
// - Known limit: if the page is hidden AND the context is still suspended, DOM
//   timers are throttled to ~1s granularity by the browser, so ticks coalesce
//   (order and count stay correct). In the app the context always runs: start()
//   is called from a user gesture and resumes it.
// - Second constructor arg is for tests only: new Metronome(bpm, { audioContext })
//   injects a shared AudioContext, and { beatsPerBar } overrides the 4/4 default.

const LEAD_IN = 0.1;         // scheduling lead-in before the first click (s)
const PUMP_MS = 40;          // loop scheduler backstop tick (ms)
const CLICK_HZ = { normal: 880, accent: 1760, go: 2000 };
const CLICK_S = { normal: 0.055, accent: 0.085, go: 0.12 };
const CLICK_GAIN = { normal: 0.9, accent: 1.0, go: 1.0 };

export class Metronome {
  constructor(bpm = 100, opts = {}) {
    this.bpm = bpm;
    this.beatsPerBar = opts.beatsPerBar || 4;
    this._ctx = opts.audioContext || null; // injectable AudioContext (tests)
    this._ownsCtx = !opts.audioContext;
    this._tickCb = null;
    this._runId = 0;          // generation; bumps invalidate every pending event
    this._timers = [];        // pending setTimeout ids of the current generation
    this._pending = [];       // scheduled clicks not yet fully played: {osc, g, when}
    this._out = null;         // master gain -> destination
    this._resolver = null;    // { resolve } of the pending start() promise
    this._loopTimer = null;
    this._loopRunId = 0;
    this._loopBeat = 0;
    this._nextBeatTime = 0;
  }

  /** Register the per-beat callback: cb(beatIndex, totalBeats, isDownbeat).
   *  Fires on each click, at (within a few ms of) the moment the click sounds. */
  onTick(cb) {
    this._tickCb = typeof cb === 'function' ? cb : null;
    return this;
  }

  /** Count-in (bars >= 1), endless loop (bars === 0 with loop: true), or no-op.
   *  Resolves when the count-in finishes (or stop() is called / loop ends). */
  async start({ bars = 1, label = false, loop = false } = {}) {
    const ctx = this._ensureCtx();
    if (ctx.state === 'suspended') {
      // fire-and-forget with a cap so a blocked context never hangs start()
      try { await Promise.race([ctx.resume(), new Promise(r => setTimeout(r, 250))]); } catch {}
    }
    this._endRun(); // abort/resolve any previous run
    const runId = ++this._runId;
    return new Promise(resolve => {
      this._resolver = { runId, resolve };
      if (loop) {
        this._startLoop(runId);
      } else if (bars > 0) {
        this._startCountIn(runId, Math.round(bars), !!label);
      } else {
        setTimeout(() => this._finish(runId), 0); // bars: 0 without loop — nothing to do
      }
    });
  }

  /** One-shot click run (accent on beat 1 of each bar) — can run during a song.
   *  Returns the number of seconds until the last beat falls. */
  playBar(bpm = this.bpm, bars = 1) {
    const ctx = this._ensureCtx();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const total = Math.max(1, Math.round(bars)) * this.beatsPerBar;
    const spb = 60 / (bpm || this.bpm);
    const t0 = ctx.currentTime + LEAD_IN;
    const runId = this._runId; // a later stop() still cancels these clicks
    for (let i = 0; i < total; i++) {
      const when = t0 + i * spb;
      const down = i % this.beatsPerBar === 0;
      this._click(when, down);
      this._at(when, runId, () => this._fire(runId, i, total, down));
    }
    return total * spb;
  }

  /** Stop everything: cancel scheduled clicks, end the loop, resolve the
   *  pending start() promise (never rejects). Safe to call any time. */
  stop() {
    this._runId++;
    this._loopRunId = 0;
    if (this._loopTimer) { clearTimeout(this._loopTimer); this._loopTimer = null; }
    for (const id of this._timers) clearTimeout(id);
    this._timers.length = 0;
    this._cutPending();
    this._endRun();
  }

  /** Extra (non-contract): stop() and release the AudioContext if we own it. */
  dispose() {
    this.stop();
    if (this._ctx && this._ownsCtx && this._ctx.state !== 'closed') {
      try { this._ctx.close().catch(() => {}); } catch {}
    }
    this._ctx = null;
    this._out = null;
  }

  // ---------------------------------------------------------------- internals

  _ensureCtx() {
    if (!this._ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this._ctx = new AC({ latencyHint: 'interactive' });
      this._ownsCtx = true;
    }
    if (!this._out) {
      this._out = this._ctx.createGain();
      this._out.gain.value = 1;
      this._out.connect(this._ctx.destination);
    }
    return this._ctx;
  }

  _startCountIn(runId, bars, label) {
    const ctx = this._ctx;
    const total = bars * this.beatsPerBar;
    const spb = 60 / this.bpm;
    const t0 = ctx.currentTime + LEAD_IN;
    for (let i = 0; i < total; i++) {
      const when = t0 + i * spb;
      const down = i % this.beatsPerBar === 0;
      this._click(when, down);
      this._at(when, runId, () => this._fire(runId, i, total, down));
    }
    if (label) { // optional "go" cue on the handover downbeat
      const tGo = t0 + total * spb;
      this._click(tGo, true, true);
      this._at(tGo, runId, () => this._fire(runId, total, total, true));
    }
    // resolve exactly on the handover downbeat (the moment the song starts,
    // and the moment the optional go cue clicks)
    this._at(t0 + total * spb + 0.005, runId, () => this._finish(runId));
  }

  _startLoop(runId) {
    this._loopRunId = runId;
    this._loopBeat = 0;
    this._nextBeatTime = this._ctx.currentTime + LEAD_IN;
    this._pump();
    this._loopTimer = setTimeout(() => this._pump(), PUMP_MS); // backstop
  }

  // Lookahead scheduler ("A Tale of Two Clocks"): audio on the context clock.
  // Lookahead covers >= 2 beats so the pump chain also re-arms from each beat's
  // own (audio-clock) callback — the loop survives DOM-timer throttling.
  _pump() {
    if (this._loopRunId !== this._runId) return;
    const ctx = this._ctx;
    const spb = 60 / this.bpm; // read each pump: bpm changes take hold live
    const la = Math.max(0.15, spb * 2 + 0.1);
    while (this._nextBeatTime < ctx.currentTime + la) {
      const i = this._loopBeat % this.beatsPerBar;
      const when = this._nextBeatTime;
      const rid = this._loopRunId;
      this._click(when, i === 0);
      this._at(when, rid, () => this._fire(rid, i, this.beatsPerBar, i === 0, true));
      this._nextBeatTime += spb;
      this._loopBeat++;
    }
    this._loopTimer = setTimeout(() => this._pump(), PUMP_MS);
  }

  _click(when, accent, go = false) {
    const ctx = this._ctx;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    const kind = go ? 'go' : accent ? 'accent' : 'normal';
    osc.type = 'sine';
    osc.frequency.value = CLICK_HZ[kind];
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(go ? 1.0 : accent ? 1.0 : CLICK_GAIN[kind], when + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, when + CLICK_S[kind]);
    osc.connect(g).connect(this._out);
    osc.start(when);
    osc.stop(when + CLICK_S[kind] + 0.05);
    osc.onended = () => { try { g.disconnect(); } catch {} };
    this._pending.push({ osc, g, when });
    if (this._pending.length > 96) this._cutPending();
  }

  // Stop oscillators that haven't finished playing (kills in-flight clicks).
  _cutPending() {
    const ctx = this._ctx;
    const now = ctx ? ctx.currentTime : 0;
    const keep = [];
    for (const p of this._pending) {
      if (p.when + CLICK_S.go + 0.06 > now) {
        try { p.osc.stop(now); } catch {}
        try { p.g.disconnect(); } catch {}
      } else {
        keep.push(p); // already silent; its onended cleanup handles the gain
      }
    }
    this._pending = keep;
  }

  // Hybrid per-event clock: a wall-clock setTimeout races a silent oscillator's
  // onended (sample-accurate, driven by the audio thread — not throttled by
  // background-tab rules). The clock osc is only scheduled while the context
  // actually runs; first event to fire wins via `done`.
  _at(when, runId, fn) {
    const ctx = this._ctx;
    let done = false;
    const go = () => {
      if (done || runId !== this._runId) return;
      done = true;
      fn();
    };
    const ms = Math.max(0, (when - ctx.currentTime) * 1000);
    const id = setTimeout(go, ms); // may be delayed/coalesced in hidden pages
    const k = this._timers.indexOf(id);
    if (k < 0) this._timers.push(id);
    if (ctx.state === 'running') {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      g.gain.value = 0;
      osc.connect(g).connect(this._out);
      osc.start(Math.max(when, ctx.currentTime + 0.001));
      osc.stop(when + 0.002);
      osc.onended = () => {
        try { g.disconnect(); } catch {}
        const i = this._timers.indexOf(id);
        if (i >= 0) this._timers.splice(i, 1);
        go();
      };
    }
  }

  _fire(runId, i, total, down, fromLoop = false) {
    if (runId !== this._runId) return;
    const cb = this._tickCb;
    if (cb) {
      try { cb(i, total, down); } catch (e) { console.error('Metronome onTick handler failed:', e); }
    }
    if (fromLoop && this._loopRunId === runId) this._pump(); // self-sustaining loop
  }

  _finish(runId) {
    if (runId !== this._runId) return;
    const r = this._resolver;
    this._resolver = null;
    if (r) r.resolve();
  }

  _endRun() { // used by stop()/restart: pending promise resolves early
    const r = this._resolver;
    this._resolver = null;
    if (r) r.resolve();
  }
}

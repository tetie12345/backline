/**
 * Backline — alphaTab integration module (tabs agent).
 *
 * Loads Guitar Pro files / alphaTex via CDN alphaTab (pinned), renders an
 * interactive horizontal-scrolling tab sheet, and exposes a small, stable API
 * for the Backline app:
 *
 *   import { AT, SOUND_FONT_URL, AT_VERSION } from './js/tabs/alphatab.js';
 *   const api = await AT.load(fileUrl, containerEl, opts?);
 *
 * The returned `api` object (see SPEC.md 'alphaTab module contract'):
 *   tracks()            -> [{index, name, shortName, instrument, instrumentName,
 *                            isGuitar, isPercussion, strings, tuning:["E4",...],
 *                            capo, volume, muted, solo}]
 *   trackInfo           -> getter, same array (alias)
 *   showOnlyTrack(i)    -> render only track i
 *   showTrack(i, bool)  -> toggle track i in the rendered set
 *   showAllTracks()     -> render all tracks again
 *   mute(i,bool)/solo(i,bool)/trackVolume(i,v)  -> playback mixer helpers
 *   on(name, fn)        -> 'position' fn(ms,tick) | 'finished' fn() | 'loaded' fn()
 *                          | 'ready' fn() | 'error' fn(err) | 'state' fn(state)
 *                          | 'metronome' fn({beat,numerator,durationMs,tick})
 *                          Returns an unsubscribe function.
 *                          NOTE 'ready' fires when the synth player is ready for
 *                          playback (requires a soundfont). It never fires in
 *                          external-media mode without a soundfont — rely on
 *                          'loaded' (render complete) there instead.
 *   onBarClick(fn)      -> fires when the user clicks a rendered bar:
 *                          fn({barIndex, startMs, endMs, startTick, endTick})
 *                          where startMs/endMs are the bar's start/end on the
 *                          SAME timeline seekMs() consumes (the score timeline
 *                          as mapped for external media). Clicks whose beat
 *                          lookup fails (released over empty space, etc.) are
 *                          ignored. Returns an unsubscribe function. Also
 *                          available module-wide as AT.onBarClick(fn), which
 *                          receives bar clicks from every loaded instance.
 *   highlightBars(a, b) -> translucent overlay over bars a..b (bar indexes,
 *                          order-agnostic; missing/undefined b defaults to a
 *                          single bar). Returns true when overlay rects were
 *                          placed; before the first render completes the range
 *                          is remembered and the overlay appears on the next
 *                          postRenderFinished. Re-applied automatically after
 *                          re-renders (track toggles). Also AT-level (routes
 *                          to the most recently loaded instance).
 *   clearBars()         -> remove the highlight overlay.
 *   durationMs()        -> total song length in ms (original tempo)
 *   totalTicks()        -> total song length in midi ticks
 *   tempoBpm()          -> initial score tempo in BPM
 *   tickPosition()      -> current cursor position in midi ticks
 *   setTickPosition(t)  -> seek the cursor/synth to tick t
 *   tickAtMs(ms)        -> map wall-clock ms -> midi tick (piecewise tempo map,
 *                          honors tempo changes)
 *   msAtTick(tick)      -> inverse of tickAtMs
 *   seekMs(ms)          -> drive the cursor to wall-clock ms of the audio
 *                          timeline (synth: tickAtMs+setTickPosition; external:
 *                          alphaTab's sync-aware mapping — see method docs)
 *   positionSeconds()   -> current cursor position in seconds
 *   play()/pause()/stop() -> synth transport (used when no audio file exists)
 *   setTempo(scale)     -> synth playback speed (1 = 100%)
 *   setExternalMedia(el)-> wire an <audio>/<video> element so it drives the
 *                          cursor (requires {externalMedia: el} load option)
 *   destroy()           -> full cleanup
 *
 * Load options `{...}`:
 *   soundFontUrl  — soundfont URL (default: bundled jsdelivr sonivox.sf2).
 *                   `null` disables the synth entirely.
 *   minimal       — true: rendering only, no player/soundfont/workers for
 *                   playback; initializes fast. tickAtMs falls back to a
 *                   score-model-derived tempo map (bar-accurate).
 *   externalMedia — HTMLMediaElement whose playback drives the cursor
 *                   (alphaTab PlayerMode.EnabledExternalMedia). The soundfont
 *                   is skipped in this mode unless soundFontUrl is given.
 *   renderMode    — 'horizontal' (default) or 'page'.
 *   metronomeVolume / countInVolume — 0..1, enables built-in synth metronome /
 *                   count-in (synth playback only).
 */

/* ------------------------------------------------------------------ */
/* CDN constants (pinned)                                             */
/* ------------------------------------------------------------------ */

export const AT_VERSION = '1.9.0';
export const AT_CDN_URL =
  `https://cdn.jsdelivr.net/npm/@coderline/alphatab@${AT_VERSION}/dist/alphaTab.min.js`;
export const SOUND_FONT_URL =
  `https://cdn.jsdelivr.net/npm/@coderline/alphatab@${AT_VERSION}/dist/soundfont/sonivox.sf2`;
// Vendored copy served next to the app (works fully offline — the desktop
// bundle and machines without internet). Falls back to the CDN if missing.
export const AT_VENDOR_URL = '/vendor/alphatab.min.js';

/* ------------------------------------------------------------------ */
/* Script loading                                                     */
/* ------------------------------------------------------------------ */

let _scriptPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => {
      if (window.alphaTab) resolve(window.alphaTab);
      else reject(new Error('alphaTab script loaded but window.alphaTab is missing'));
    };
    s.onerror = () => {
      s.remove();
      reject(new Error('Failed to load alphaTab from ' + src));
    };
    document.head.appendChild(s);
  });
}

function ensureAlphaTab() {
  if (typeof window !== 'undefined' && window.alphaTab) {
    return Promise.resolve(window.alphaTab);
  }
  if (!_scriptPromise) {
    _scriptPromise = loadScript(AT_VENDOR_URL).catch((localErr) => {
      // vendored copy missing (e.g. bare static checkout) — try the CDN
      return loadScript(AT_CDN_URL).catch(() => {
        _scriptPromise = null;
        throw localErr;
      });
    });
  }
  return _scriptPromise;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** midi note number -> note name like "E4" (Songsterr/SPEC format). */
export function midiToNoteName(m) {
  const n = Math.round(m);
  return NOTE_NAMES[((n % 12) + 12) % 12] + (Math.floor(n / 12) - 1);
}

/** GM program -> is it a guitar-family instrument (GM 24..31)? */
function isGuitarProgram(program) {
  return program >= 24 && program <= 31;
}

/** General MIDI level 1 instrument names, program 0..127. */
const GM_NAMES = [
  'Acoustic Grand Piano', 'Bright Acoustic Piano', 'Electric Grand Piano', 'Honky-tonk Piano',
  'Electric Piano 1', 'Electric Piano 2', 'Harpsichord', 'Clavi',
  'Celesta', 'Glockenspiel', 'Music Box', 'Vibraphone',
  'Marimba', 'Xylophone', 'Tubular Bells', 'Dulcimer',
  'Drawbar Organ', 'Percussive Organ', 'Rock Organ', 'Church Organ',
  'Reed Organ', 'Accordion', 'Harmonica', 'Tango Accordion',
  'Acoustic Guitar (nylon)', 'Acoustic Guitar (steel)', 'Electric Guitar (jazz)', 'Electric Guitar (clean)',
  'Electric Guitar (muted)', 'Overdriven Guitar', 'Distortion Guitar', 'Guitar harmonics',
  'Acoustic Bass', 'Electric Bass (finger)', 'Electric Bass (pick)', 'Fretless Bass',
  'Slap Bass 1', 'Slap Bass 2', 'Synth Bass 1', 'Synth Bass 2',
  'Violin', 'Viola', 'Cello', 'Contrabass',
  'Tremolo Strings', 'Pizzicato Strings', 'Orchestral Harp', 'Timpani',
  'String Ensemble 1', 'String Ensemble 2', 'Synth Strings 1', 'Synth Strings 2',
  'Choir Aahs', 'Voice Oohs', 'Synth Choir', 'Orchestra Hit',
  'Trumpet', 'Trombone', 'Tuba', 'Muted Trumpet',
  'French Horn', 'Brass Section', 'Synth Brass 1', 'Synth Brass 2',
  'Soprano Sax', 'Alto Sax', 'Tenor Sax', 'Baritone Sax',
  'Oboe', 'English Horn', 'Bassoon', 'Clarinet',
  'Piccolo', 'Flute', 'Recorder', 'Pan Flute',
  'Blown Bottle', 'Shakuhachi', 'Whistle', 'Ocarina',
  'Lead 1 (square)', 'Lead 2 (sawtooth)', 'Lead 3 (calliope)', 'Lead 4 (chiff)',
  'Pad 1 (new age)', 'Pad 2 (warm)', 'Pad 3 (polysynth)', 'Pad 4 (choir)',
  'Pad 5 (bowed)', 'Pad 6 (metallic)', 'Pad 7 (halo)', 'Pad 8 (sweep)',
  'FX 1 (rain)', 'FX 2 (soundtrack)', 'FX 3 (crystal)', 'FX 4 (atmosphere)',
  'FX 5 (brightness)', 'FX 6 (goblins)', 'FX 7 (echoes)', 'FX 8 (sci-fi)',
  'Sitar', 'Banjo', 'Shamisen', 'Koto',
  'Kalimba', 'Bag pipe', 'Fiddle', 'Shanai',
  'Tinkle Bell', 'Agogo', 'Steel Drums', 'Woodblock',
  'Taiko Drum', 'Melodic Tom', 'Synth Drum', 'Reverse Cymbal',
  'Guitar Fret Noise', 'Breath Noise', 'Seashore', 'Bird Tweet',
  'Telephone Ring', 'Helicopter', 'Applause', 'Gunshot',
];

/**
 * Piecewise tempo map: sorted breakpoints [{tick, ms}] with constant tempo
 * between them. Converts both ways between wall-clock ms and midi ticks.
 */
class TempoMap {
  /** @param {Array<{tick:number, msPerTick:number}>} segs sorted by tick, first seg starts at tick 0 */
  constructor(segs) {
    this.segs = segs;
    this.points = [];
    let ms = 0;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (i > 0) {
        const prev = segs[i - 1];
        ms += (s.tick - prev.tick) * prev.msPerTick;
      }
      this.points.push({ tick: s.tick, ms, msPerTick: s.msPerTick });
    }
  }

  /** tick -> ms */
  msAtTick(tick) {
    const p = this.points;
    if (!p.length) return 0;
    let t = tick;
    if (t <= p[0].tick) {
      return p[0].ms + (t - p[0].tick) * p[0].msPerTick;
    }
    let lo = 0, hi = p.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (p[mid].tick <= t) lo = mid; else hi = mid - 1;
    }
    return p[lo].ms + (t - p[lo].tick) * p[lo].msPerTick;
  }

  /** ms -> tick (piecewise inverse, linear within a segment) */
  tickAtMs(ms) {
    const p = this.points;
    if (!p.length) return 0;
    let t = ms;
    if (t <= p[0].ms) return p[0].tick + (t - p[0].ms) / p[0].msPerTick;
    let lo = 0, hi = p.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (p[mid].ms <= t) lo = mid; else hi = mid - 1;
    }
    return p[lo].tick + (t - p[lo].ms) / p[lo].msPerTick;
  }

  get endMs() {
    const p = this.points;
    const last = p[p.length - 1];
    return last.ms;
  }
}

/**
 * Build a TempoMap from the generated MidiFile (player time axis — exactly
 * the axis `tickPosition`/`setTickPosition` operate in).
 * alphaTab emits tempo changes as MidiEventType.TempoChange (=81) events
 * whose `value` is microseconds per quarter note (SMF SetTempo semantics).
 */
function tempoMapFromMidi(midiFile, fallbackBpm, alphaTab) {
  try {
    const div = midiFile.division || 480;
    const tempoType = (alphaTab.midi && alphaTab.midi.MidiEventType && alphaTab.midi.MidiEventType.TempoChange) || 81;
    const tempos = [];
    const events = midiFile.events || [];
    for (const e of events) {
      if (e && e.type === tempoType) {
        // TempoChange events carry `beatsPerMinute` directly (alphaTab 1.9)
        const bpm = typeof e.beatsPerMinute === 'number' ? e.beatsPerMinute
          : (typeof e.value === 'number' ? (e.value > 1000 ? 60e6 / e.value : e.value) : NaN);
        if (bpm > 0) tempos.push({ tick: e.tick, us: 60e6 / bpm });
      }
    }
    tempos.sort((a, b) => a.tick - b.tick);
    if (!tempos.length || tempos[0].tick > 0) {
      tempos.unshift({ tick: 0, us: fallbackBpm > 0 ? 60e6 / fallbackBpm : 500000 });
    }
    // merge segments: drop duplicate-tick entries (keep the last tempo), clamp at 0
    const merged = [];
    for (const t of tempos) {
      const tick = Math.max(0, t.tick);
      const msPerTick = t.us / div / 1000;
      if (merged.length && merged[merged.length - 1].tick === tick) {
        merged[merged.length - 1].msPerTick = msPerTick;
      } else if (merged.length && tick < merged[merged.length - 1].tick) {
        continue; // out of order safety
      } else {
        merged.push({ tick, msPerTick });
      }
    }
    if (!merged.length) merged.push({ tick: 0, msPerTick: 60000 / (120 * 960) });
    return new TempoMap(merged);
  } catch (e) {
    return null;
  }
}

/** Model ticks per quarter note — derived, with sane fallback. */
function deriveTicksPerQuarter(score) {
  const candidates = [];
  try {
    for (const bar of score.masterBars) {
      const dur = bar.calculateDuration();
      const n = bar.timeSignatureNumerator || 4;
      const d = bar.timeSignatureDenominator || 4;
      if (dur > 0) candidates.push((dur * d) / (4 * n));
    }
  } catch (e) { /* ignore */ }
  const known = [96, 192, 240, 384, 480, 960, 1024, 1920];
  for (const c of candidates) {
    for (const k of known) {
      if (Math.abs(c - k) < 1) return k;
    }
  }
  return candidates.length ? Math.round(candidates[0]) : 960;
}

/**
 * Build a fallback TempoMap from the score model (works even when the player
 * is disabled/minimal and no MidiFile exists). Uses MasterBar.start ticks and
 * per-bar tempoAutomations. Bar-accurate; note: the tick axis is the *model*
 * axis (may differ from the player axis by midiFile.tickShift).
 */
function tempoMapFromScore(score) {
  try {
    const tpq = deriveTicksPerQuarter(score);
    const bars = score.masterBars;
    const raw = [];
    let tempo = (score.tempo && score.tempo > 0) ? score.tempo : 120;
    for (const bar of bars) {
      const t = bar.tempoAutomation && bar.tempoAutomation.value;
      if (t > 0) tempo = t;
      const msPerTick = 60000 / (tempo * tpq);
      raw.push({ tick: Math.max(0, bar.start), msPerTick });
    }
    if (!raw.length) raw.push({ tick: 0, msPerTick: 60000 / (120 * tpq) });
    // dedup + sort by tick (tempo changes land at bar boundaries)
    raw.sort((a, b) => a.tick - b.tick);
    const segs = [];
    for (const s of raw) {
      if (segs.length && segs[segs.length - 1].tick === s.tick) {
        segs[segs.length - 1].msPerTick = s.msPerTick;
      } else {
        segs.push(s);
      }
    }
    return new TempoMap(segs);
  } catch (e) {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* External media wiring (documented alphaTab IExternalMediaHandler)   */
/* ------------------------------------------------------------------ */

/**
 * Wire alphaTab <-> media element both ways:
 *  - alphaTab -> media: seek/play/pause/rate/volume via IExternalMediaHandler
 *  - media -> alphaTab: position updates via output.updatePosition(ms)
 *        (50ms cadence while playing + immediate on timeupdate/seeked)
 * Returns an unwire() function.
 */
function wireExternalMedia(at, media, state) {
  const output = at.player && at.player.output;
  if (!output || typeof output.updatePosition !== 'function') {
    throw new Error(
      'setExternalMedia: this instance was not created with the {externalMedia} load option ' +
      '(alphaTab PlayerMode.EnabledExternalMedia). Recreate via AT.load(..., {externalMedia: el}).'
    );
  }
  // Score-time = media-time + offsetMs (Backline per-song audio<->tab sync
  // calibration). The offset lives on `state` so api.setExternalOffsetMs can
  // change it live; every mapping below must go through it.
  const off = () => state.mediaOffsetMs || 0;

  const handler = {
    get backingTrackDuration() {
      const d = media.duration;
      return Number.isFinite(d) ? d * 1000 : 0;
    },
    get playbackRate() { return media.playbackRate; },
    set playbackRate(v) { media.playbackRate = v; },
    get masterVolume() { return media.volume; },
    set masterVolume(v) { media.volume = v; },
    seekTo(time) {
      // alphaTab gives score-time ms; media elements work in seconds and live
      // on the un-shifted audio timeline
      media.currentTime = (time - off()) * (media.playbackRate || 1) / 1000;
    },
    play() { const p = media.play(); if (p && p.catch) p.catch(() => {}); },
    pause() { media.pause(); },
  };
  output.handler = handler;

  let timer = 0;
  const update = () => {
    output.updatePosition((media.currentTime / (media.playbackRate || 1)) * 1000 + off());
  };
  state.mediaRefresh = update;
  const onPlay = () => {
    window.clearInterval(timer);
    at.play();          // alphaTab cursor follows the media clock
    update();
    timer = window.setInterval(update, 50);
  };
  const onPause = () => {
    window.clearInterval(timer);
    timer = 0;
    at.pause();
  };
  const onRate = () => { at.playbackSpeed = media.playbackRate; };
  const onVolume = () => { at.masterVolume = media.volume; };

  media.addEventListener('timeupdate', update);
  media.addEventListener('seeked', update);
  media.addEventListener('play', onPlay);
  media.addEventListener('pause', onPause);
  media.addEventListener('ratechange', onRate);
  media.addEventListener('volumechange', onVolume);
  update(); // initial position (media may already be positioned)

  return function unwire() {
    window.clearInterval(timer);
    media.removeEventListener('timeupdate', update);
    media.removeEventListener('seeked', update);
    media.removeEventListener('play', onPlay);
    media.removeEventListener('pause', onPause);
    media.removeEventListener('ratechange', onRate);
    media.removeEventListener('volumechange', onVolume);
    try { output.handler = null; } catch (e) { /* already gone */ }
  };
}

/* ------------------------------------------------------------------ */
/* Instance registry (one api per container)                          */
/* ------------------------------------------------------------------ */

const _instances = new Map(); // container element -> wrapper api

/* ------------------------------------------------------------------ */
/* Module-level bar-click plumbing (AT.onBarClick etc.)                */
/* ------------------------------------------------------------------ */

/**
 * Global 'barClick' listeners registered via AT.onBarClick(). Every loaded
 * instance forwards its bar clicks here so the app can subscribe before (or
 * without knowing about) the api object returned by AT.load().
 */
const _globalBarClickSubs = new Set();

/** Most recently created instance api — routing target for AT.highlightBars/clearBars. */
let _lastApi = null;

function _emitGlobalBarClick(info) {
  for (const fn of Array.from(_globalBarClickSubs)) {
    try { fn(info); } catch (e) { console.error('alphatab.js barClick listener error', e); }
  }
}

/* ------------------------------------------------------------------ */
/* Main loader                                                        */
/* ------------------------------------------------------------------ */

async function init(source, container, opts = {}) {
  if (!container) throw new Error('AT.load: container element is required');
  const prev = _instances.get(container);
  if (prev) {
    try { prev.destroy(); } catch (e) { /* ignore */ }
    _instances.delete(container);
  }

  const alphaTab = await ensureAlphaTab();

  const minimal = !!opts.minimal;
  const externalMedia = opts.externalMedia || null;
  const soundFontUrl = opts.soundFontUrl === undefined ? SOUND_FONT_URL : opts.soundFontUrl;
  const useSoundfont = !minimal && !externalMedia && !!soundFontUrl;

  const settings = {
    core: {
      // full (non-lazy) render by default: alphaTab's lazy IntersectionObserver
      // population is unreliable in headless/automation contexts and the app
      // renders one song at a time. Override via opts.settings.core.
      enableLazyLoading: false,
    },
    display: {
      layoutMode: opts.renderMode === 'page' ? 'page' : 'horizontal',
    },
    player: {
      playerMode: minimal
        ? alphaTab.PlayerMode.Disabled
        : (externalMedia ? alphaTab.PlayerMode.EnabledExternalMedia
                         : alphaTab.PlayerMode.EnabledAutomatic),
      // The Backline player owns the transport and implements its own bar-range
      // selection (onBarClick + highlightBars). alphaTab's built-ins would
      // seek the synth/media on click and draw a competing playback-range
      // selection; disable both (callers can still re-enable via opts.settings.player).
      enableSeekToClick: false,
      enablePlaybackRangeSelection: false,
    },
  };
  if (opts.scrollElement) settings.player.scrollElement = opts.scrollElement;
  // escape hatch: merge caller-provided settings sections (e.g. core/logLevel)
  if (opts.settings && typeof opts.settings === 'object') {
    for (const [section, values] of Object.entries(opts.settings)) {
      if (!values || typeof values !== 'object') continue;
      settings[section] = Object.assign({}, settings[section], values);
    }
  }

  if (source.tex) {
    // documented pattern: with core.tex=true alphaTab renders the element's
    // text content as alphaTex
    settings.core.tex = true;
    container.textContent = source.tex;
  } else {
    settings.core.file = source.file;
  }
  if (useSoundfont) settings.player.soundFont = soundFontUrl;

  const at = new alphaTab.AlphaTabApi(container, settings);

  /* ---------------- internal state ---------------- */
  const state = {
    score: null,
    midi: null,            // MidiFile (from midiLoad) — player time axis
    midiMap: null,         // TempoMap from midi
    scoreMap: null,        // TempoMap fallback from score model
    loaded: false,         // first postRenderFinished happened
    ready: false,          // playerReady happened (synth mode)
    visible: [],           // rendered Track models
    subs: [],              // alphaTab event subscriptions
    mediaUnwire: null,
    mediaOffsetMs: opts.externalOffsetMs || 0,
    mediaRefresh: null,
    barHighlight: null,     // {from, to} for the bar-range highlight overlay
    destroyed: false,
    mode: minimal ? 'none' : (externalMedia ? 'external' : 'synth'),
  };

  state.scoreMap = null; // built on scoreLoaded

  const listeners = { position: [], finished: [], loaded: [], ready: [], error: [], state: [], metronome: [], barClick: [] };
  function emit(name, ...args) {
    for (const fn of listeners[name].slice()) {
      try { fn(...args); } catch (e) { console.error('alphatab.js listener error', e); }
    }
  }

  function sub(emitter, fn) {
    if (!emitter || !emitter.on) return;
    const s = emitter.on(fn);
    state.subs.push(s);
  }

  /* ---------------- score / tempo maps ---------------- */
  sub(at.scoreLoaded, (score) => {
    state.score = score;
    state.scoreMap = tempoMapFromScore(score);
  });

  sub(at.midiLoad, (midi) => {
    state.midi = midi;
    const bpm = state.score && state.score.tempo ? state.score.tempo : 120;
    state.midiMap = tempoMapFromMidi(midi, bpm, alphaTab);
  });

  /* ---------------- lifecycle flags & events ---------------- */
  sub(at.postRenderFinished, () => {
    if (!state.loaded) {
      state.loaded = true;
      emit('loaded');
    }
  });

  sub(at.playerReady, () => {
    if (!state.ready) {
      state.ready = true;
      emit('ready');
    }
  });

  sub(at.error, (args) => {
    emit('error', {
      type: args && args.type !== undefined ? String(args.type) : 'unknown',
      severity: args && args.severity !== undefined ? String(args.severity) : 'error',
      message: (args && args.message) || 'alphaTab error',
      detail: args && args.detail ? String(args.detail) : null,
    });
  });

  sub(at.playerPositionChanged, (args) => {
    emit('position', args.currentTime, args.currentTick);
  });

  sub(at.playerFinished, () => {
    emit('finished');
  });

  sub(at.playerStateChanged, (args) => {
    const s = args && args.state !== undefined ? args.state : null;
    // PlayerState enum: Paused=0, Playing=1, Stopped=2 (read enum object when available)
    const PS = alphaTab.synth && alphaTab.synth.PlayerState;
    let name;
    if (PS) name = s === PS.Playing ? 'playing' : s === PS.Paused ? 'paused' : 'stopped';
    else name = s === 1 ? 'playing' : s === 0 ? 'paused' : 'stopped';
    emit('state', name, !!(args && args.stopped));
  });

  try {
    const Met = alphaTab.midi && alphaTab.midi.MidiEventType;
    const metronomeType = Met ? (Met.AlphaTabMetronome !== undefined ? Met.AlphaTabMetronome : Met.SystemExclusive2) : null;
    if (metronomeType !== null && metronomeType !== undefined) {
      at.midiEventsPlayedFilter = [metronomeType];
    }
    sub(at.midiEventsPlayed, (args) => {
      if (!args || !args.events) return;
      for (const e of args.events) {
        if (e && e.isMetronome) {
          emit('metronome', {
            beat: (e.metronomeNumerator || 0) + 1,   // 1-based beat within bar
            numerator: e.metronomeNumerator || 0,
            durationMs: e.metronomeDurationInMilliseconds || 0,
            tick: e.tick,
          });
        }
      }
    });
  } catch (e) {
    console.warn('alphatab.js: metronome event setup failed', e);
  }

  /* ---------------- bar clicks & range highlight ---------------- */
  /**
   * Tick of a master bar's start on the axis `tickAtMs`/`msAtTick` live in
   * (the same axis seekMs() consumes). The generated midi file shifts all
   * playback ticks by `midiTickShift` (non-zero for scores with pickup
   * beats); without a midi (minimal mode) the model axis is used as-is.
   */
  function masterBarStartTick(masterBar) {
    let tick = Math.max(0, masterBar.start || 0);
    if (state.midiMap && at.midiTickShift) tick += at.midiTickShift;
    return tick;
  }

  /** {index, start, end} tick range of a master bar on the playback axis. */
  function barTickRange(masterBar) {
    const score = state.score || at.score;
    const bars = score && score.masterBars;
    const index = (typeof masterBar.index === 'number' && masterBar.index >= 0)
      ? masterBar.index
      : (bars ? bars.indexOf(masterBar) : -1);
    let dur = 0;
    try { dur = masterBar.calculateDuration() || 0; } catch (e) { dur = 0; }

    const start = masterBarStartTick(masterBar);
    let end;
    if (bars && bars.length && index >= 0 && index + 1 < bars.length) {
      // bars are contiguous: the next bar starts where this one ends
      end = masterBarStartTick(bars[index + 1]);
    } else if (at.endTick > 0) {
      end = at.endTick; // last bar: the player's own end
    } else {
      end = start + dur;
    }
    if (!(end > start)) end = start + Math.max(1, dur);
    if (!(end > start)) end = start + 1; // degenerate (empty tail bar) — stay monotonic
    return { index, start, end };
  }

  /**
   * {barIndex, startMs, endMs} for a master bar, mapped through the exact
   * TempoMap `tickAtMs()`/`seekMs()` consume (midi map, score-model fallback).
   */
  function barClickInfo(masterBar) {
    const r = barTickRange(masterBar);
    const map = state.midiMap || state.scoreMap;
    const startMs = map ? map.msAtTick(r.start) : 0;
    let endMs = map ? map.msAtTick(r.end) : 0;
    if (!(endMs > startMs)) endMs = startMs;
    return {
      barIndex: r.index,
      startMs: Math.round(startMs * 1000) / 1000,
      endMs: Math.round(endMs * 1000) / 1000,
      startTick: r.start,
      endTick: r.end,
    };
  }

  /**
   * Place the highlight overlay for state.barHighlight into the alphaTab
   * surface (.at-surface div — the same coordinate space the mouse hit
   * testing uses). One translucent rect per staff system (i.e. per row),
   * unioned over all rendered staves of the selected master bars.
   * Returns false when there is nothing rendered yet (the postRenderFinished
   * hook re-runs it, so a highlightBars() call before load completes stays
   * pending).
   */
  function renderBarHighlight() {
    const sel = state.barHighlight;
    if (!sel || state.destroyed) return false;
    let systems = null;
    try {
      const lookup = at.boundsLookup;
      systems = lookup && lookup.staffSystems ? Array.from(lookup.staffSystems) : null;
    } catch (e) { systems = null; }
    if (!systems || !systems.length) return false;

    let surface = null;
    try { surface = container.querySelector ? container.querySelector('.at-surface') : null; }
    catch (e) { surface = null; }
    const layer = surface || container;
    if (!layer || typeof layer.appendChild !== 'function') return false;

    let root = null;
    try { root = layer.querySelector ? layer.querySelector('.bl-bar-highlight-layer') : null; }
    catch (e) { root = null; }
    if (!root || !root.isConnected) {
      root = document.createElement('div');
      root.className = 'bl-bar-highlight-layer';
      root.style.position = 'absolute';
      root.style.left = '0';
      root.style.top = '0';
      root.style.width = '100%';
      root.style.height = '100%';
      root.style.pointerEvents = 'none';
      root.style.zIndex = '5';
      layer.appendChild(root);
    }
    root.textContent = '';

    let placed = 0;
    for (const sys of systems) {
      if (!sys || !sys.bars) continue;
      // union the selected master bar(s) across every staff rendered in this system
      let u = null;
      for (const barBounds of sys.bars) {
        if (!barBounds || typeof barBounds.index !== 'number') continue;
        if (barBounds.index < sel.from || barBounds.index > sel.to) continue;
        const rb = barBounds.realBounds;
        if (!rb) continue;
        if (!u) {
          u = { x: rb.x, y: rb.y, w: rb.w, h: rb.h };
        } else {
          const x2 = Math.max(u.x + u.w, rb.x + rb.w);
          const y2 = Math.max(u.y + u.h, rb.y + rb.h);
          u.x = Math.min(u.x, rb.x);
          u.y = Math.min(u.y, rb.y);
          u.w = x2 - u.x;
          u.h = y2 - u.y;
        }
      }
      if (u && u.w > 0 && u.h > 0) {
        const rect = document.createElement('div');
        rect.className = 'bl-bar-highlight';
        rect.style.position = 'absolute';
        rect.style.left = u.x + 'px';
        rect.style.top = u.y + 'px';
        rect.style.width = u.w + 'px';
        rect.style.height = u.h + 'px';
        rect.style.background = 'rgba(138, 180, 248, 0.22)';
        rect.style.outline = '1px solid rgba(138, 180, 248, 0.45)';
        rect.style.outlineOffset = '-1px';
        rect.style.borderRadius = '2px';
        root.appendChild(rect);
        placed++;
      }
    }
    return placed > 0;
  }

  function clearBarHighlight() {
    try {
      const surface = container.querySelector ? container.querySelector('.at-surface') : null;
      const layer = surface || container;
      if (layer && layer.querySelector) {
        const root = layer.querySelector('.bl-bar-highlight-layer');
        if (root) root.remove();
      }
    } catch (e) { /* ignore */ }
  }

  // click on a rendered bar: alphaTab resolves the beat under the release
  // point; walk up to its master bar and map to the seekMs() timeline.
  // alphaTab 1.9 passes the Beat model directly; accept the older
  // BeatBounds {beat} wrapper shape too.
  sub(at.beatMouseUp, (arg) => {
    try {
      const beat = arg && arg.beat ? arg.beat : arg;
      const bar = beat && beat.voice && beat.voice.bar;
      const masterBar = bar && bar.masterBar;
      if (!masterBar) return; // lookup failed (empty space, disposed) — ignore click
      const info = barClickInfo(masterBar);
      if (!info || info.barIndex < 0) return;
      emit('barClick', info);
      _emitGlobalBarClick(info);
    } catch (e) {
      // odd score models may fail the lookup — ignore the click
    }
  });

  // re-place the highlight overlay whenever the sheet is re-rendered
  sub(at.postRenderFinished, () => {
    try { renderBarHighlight(); } catch (e) { /* ignore */ }
  });


  /* ---------------- wrapper api ---------------- */
  const api = {
    /** underlying alphaTab.AlphaTabApi (escape hatch) */
    _at: at,
    mode: () => state.mode,

    /* ---- tracks ---- */
    tracks() {
      const score = at.score;
      if (!score || !score.tracks) return [];
      return score.tracks.map((track) => {
        const staff = (track.staves || []).find((s) => s.showTablature) || (track.staves || [])[0] || null;
        const tuning = staff && staff.tuning ? Array.from(staff.tuning) : [];
        const program = track.playbackInfo ? track.playbackInfo.program : 0;
        return {
          index: track.index,
          name: track.name || '',
          shortName: track.shortName || track.name || '',
          instrument: program,
          instrumentName: GM_NAMES[program % 128] || 'Unknown',
          isGuitar: !track.isPercussion && isGuitarProgram(program),
          isPercussion: !!track.isPercussion,
          strings: tuning.length,
          tuning: tuning.map(midiToNoteName),
          tuningRaw: tuning,
          capo: staff ? staff.capo || 0 : 0,
          volume: track.playbackInfo ? track.playbackInfo.volume / 16 : 1,
          muted: track.playbackInfo ? !!track.playbackInfo.isMute : false,
          solo: track.playbackInfo ? !!track.playbackInfo.isSolo : false,
        };
      });
    },

    get trackInfo() { return api.tracks(); },

    showOnlyTrack(i) {
      const t = at.score && at.score.tracks ? at.score.tracks[i] : null;
      if (!t) return false;
      state.visible = [t];
      at.renderTracks(state.visible);
      return true;
    },

    showTrack(i, visible) {
      const t = at.score && at.score.tracks ? at.score.tracks[i] : null;
      if (!t) return false;
      let list = state.visible.length ? state.visible.slice() : at.score.tracks.slice();
      const idx = list.indexOf(t);
      if (visible && idx < 0) list.push(t);
      if (!visible && idx >= 0) list.splice(idx, 1);
      if (!list.length) return false; // never render an empty sheet
      state.visible = list;
      at.renderTracks(list);
      return true;
    },

    showAllTracks() {
      if (!at.score) return false;
      state.visible = at.score.tracks.slice();
      at.renderTracks(state.visible);
      return true;
    },

    mute(i, on) {
      const t = at.score && at.score.tracks ? at.score.tracks[i] : null;
      if (t) at.changeTrackMute([t], !!on);
    },
    solo(i, on) {
      const t = at.score && at.score.tracks ? at.score.tracks[i] : null;
      if (t) at.changeTrackSolo([t], !!on);
    },
    trackVolume(i, v) {
      const t = at.score && at.score.tracks ? at.score.tracks[i] : null;
      if (t) at.changeTrackVolume([t], Math.max(0, Math.min(1, v)));
    },

    /* ---- events ---- */
    on(name, fn) {
      if (!(name in listeners)) throw new Error(`AT api: unknown event "${name}"`);
      listeners[name].push(fn);
      // late subscribers to already-fired lifecycle events get an immediate call
      if (name === 'loaded' && state.loaded) queueMicrotask(() => fn());
      if (name === 'ready' && state.ready) queueMicrotask(() => fn());
      return () => {
        const i = listeners[name].indexOf(fn);
        if (i >= 0) listeners[name].splice(i, 1);
      };
    },

    /**
     * Subscribe to clicks on rendered bars. Fires with
     * {barIndex, startMs, endMs, startTick, endTick} — startMs/endMs are on
     * the same timeline seekMs() consumes. Clicks that don't resolve to a
     * rendered bar are ignored. Returns unsubscribe.
     */
    onBarClick(fn) {
      if (typeof fn !== 'function') throw new Error('onBarClick: callback function required');
      listeners.barClick.push(fn);
      return () => {
        const i = listeners.barClick.indexOf(fn);
        if (i >= 0) listeners.barClick.splice(i, 1);
      };
    },

    /**
     * Translucent overlay over the bar range [a..b] (bar indexes, any order;
     * a single bar when b is omitted). Returns true once overlay rects were
     * placed; called before the first render completes it is remembered and
     * re-applied on every re-render until it can be placed.
     */
    highlightBars(fromBar, toBar) {
      const score = state.score || at.score;
      const total = score && score.masterBars ? score.masterBars.length : 0;
      if (!total) return false;
      let a = fromBar === undefined || fromBar === null ? NaN : Math.round(Number(fromBar));
      let b = toBar === undefined || toBar === null ? a : Math.round(Number(toBar));
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
      if (a > b) { const t = a; a = b; b = t; }
      a = Math.max(0, a);
      b = Math.min(total - 1, b);
      if (a > b) return false;
      state.barHighlight = { from: a, to: b };
      return renderBarHighlight();
    },

    /** Remove the bar-range highlight overlay (and the pending range). */
    clearBars() {
      state.barHighlight = null;
      clearBarHighlight();
    },

    /* ---- dimensions / tempo ---- */
    durationMs() {
      if (at.endTime && at.endTime > 0) return at.endTime;
      // extrapolate the tempo map to the song end (handles the tail after the
      // last tempo change — segment start points alone under-report)
      const map = state.midiMap || state.scoreMap;
      if (map) return map.msAtTick(api.totalTicks());
      return 0;
    },

    totalTicks() {
      if (at.endTick && at.endTick > 0) return at.endTick;
      const bars = state.score && state.score.masterBars;
      if (bars && bars.length) {
        const last = bars[bars.length - 1];
        return last.start + last.calculateDuration();
      }
      return 0;
    },

    tempoBpm() {
      const score = state.score || at.score;
      if (!score) return 0;
      const bar = score.masterBars && score.masterBars[0];
      const t = bar && bar.tempoAutomation && bar.tempoAutomation.value;
      if (t > 0) return t;
      return score.tempo || 0;
    },

    /* ---- position ---- */
    tickPosition() {
      return at.tickPosition || 0;
    },

    setTickPosition(tick) {
      at.tickPosition = tick; // alphaTab seeks (synth) or seeks the media (external)
    },

    tickAtMs(ms) {
      const map = state.midiMap || state.scoreMap;
      if (!map) return 0;
      let tick = map.tickAtMs(Math.max(0, ms));
      if (state.midiMap && at.endTick > 0) tick = Math.min(tick, at.endTick);
      return Math.round(tick);
    },

    msAtTick(tick) {
      const map = state.midiMap || state.scoreMap;
      return map ? map.msAtTick(tick) : 0;
    },

    /**
     * Seek the tab cursor to wall-clock `ms` of the audio timeline.
     *  - synth mode: tickAtMs(ms) + setTickPosition (pure cursor seek)
     *  - external-media mode: the cursor is driven exactly as alphaTab maps
     *    the backing-track time (honors embedded GP8 sync points). This is the
     *    alphaTab-native way to sync the cursor with a real <audio> element;
     *    the media itself is not repositioned (the parent owns the transport).
     * Caveat: alphaTab completes stop() asynchronously and resets the position,
     * so don't seek in the same tick right after stop() (give it ~0.3s).
     */
    seekMs(ms) {
      if (state.mode === 'external') {
        const output = at.player && at.player.output;
        if (output && typeof output.updatePosition === 'function') {
          output.updatePosition(ms);
          return;
        }
      }
      api.setTickPosition(api.tickAtMs(ms));
    },

    positionSeconds() {
      const t = api.tickPosition();
      const map = state.midiMap || state.scoreMap;
      if (map) return map.msAtTick(t) / 1000;
      return at.timePosition ? at.timePosition / 1000 : 0;
    },

    /* ---- transport (synth) ---- */
    play() { at.play(); },
    pause() { at.pause(); },
    stop() { at.stop(); },
    setTempo(scale) { at.playbackSpeed = Math.max(0.1, Math.min(4, scale)); },

    /* ---- synth metronome / count-in (synth playback only) ---- */
    setMetronomeVolume(v) { at.metronomeVolume = Math.max(0, Math.min(1, v)); },
    setCountInVolume(v) { at.countInVolume = Math.max(0, Math.min(1, v)); },

    /* ---- external media ---- */
    setExternalMedia(el) {
      if (state.mediaUnwire) state.mediaUnwire();
      state.mediaUnwire = wireExternalMedia(at, el, state);
    },

    /** Per-song audio<->tab calibration (ms). Live: next position update moves
     *  the cursor by the delta without touching the media element. */
    setExternalOffsetMs(ms) {
      state.mediaOffsetMs = Math.round(ms) || 0;
      if (state.mediaRefresh) state.mediaRefresh();
    },
    getExternalOffsetMs() { return state.mediaOffsetMs || 0; },

    /* ---- cleanup ---- */
    destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      state.barHighlight = null;
      clearBarHighlight();
      if (state.mediaUnwire) { state.mediaUnwire(); state.mediaUnwire = null; }
      for (const s of state.subs) {
        try { if (s && s.off) s.off(); } catch (e) { /* ignore */ }
      }
      state.subs.length = 0;
      try { at.destroy(); } catch (e) { /* ignore */ }
      if (_instances.get(container) === api) _instances.delete(container);
      if (_lastApi === api) _lastApi = null;
    },

    /* ---- debug/introspection (non-contract, for tests & troubleshooting) ---- */
    _debug() {
      return {
        mode: state.mode,
        loaded: state.loaded,
        ready: state.ready,
        hasMidiMap: !!state.midiMap,
        hasScoreMap: !!state.scoreMap,
        scoreMapPoints: state.scoreMap ? state.scoreMap.points.length : 0,
        midiMapPoints: state.midiMap ? state.midiMap.points.length : 0,
        division: state.midi ? state.midi.division : null,
        tickShift: state.midi ? state.midi.tickShift : null,
        endTick: at.endTick,
        endTime: at.endTime,
        playerMode: at.settings && at.settings.player ? at.settings.player.playerMode : null,
        layoutMode: at.settings && at.settings.display ? at.settings.display.layoutMode : null,
        hasPlayer: !!at.player,
        tracksRendered: at.tracks ? at.tracks.length : 0,
        midiEventCount: state.midi && state.midi.events ? state.midi.events.length : null,
        midiTempoMetaCount: state.midi && state.midi.events ?
          Array.from(state.midi.events).filter((e) => e && e.type === 81).length : null,
        midiTempoEvents: state.midi && state.midi.events ?
          Array.from(state.midi.events).filter((e) => e && e.type === 81).map((e) => ({
            tick: e.tick, value: e.value, keys: Object.keys(e).join(','),
          })) : null,
        midiEventTypes: state.midi && state.midi.events ?
          (() => { const h = {}; for (const e of Array.from(state.midi.events)) { const k = (e && e.constructor && e.constructor.name || '?') + ':' + e.type; h[k] = (h[k] || 0) + 1; } return h; })() : null,
        midiTracks: state.midi && state.midi.tracks ? state.midi.tracks.map((t) => ({
          events: t.events ? t.events.length : -1,
          ctor: t.constructor && t.constructor.name,
          first: t.events && t.events.length ? Array.from(t.events).slice(0, 6).map((e) => ({ tick: e.tick, type: e.type, ctor: e.constructor && e.constructor.name, meta: e.metaNumber, val: e.value })) : null,
        })) : null,
      };
    },
  };

  // options applied post-construction
  if (typeof opts.metronomeVolume === 'number') api.setMetronomeVolume(opts.metronomeVolume);
  if (typeof opts.countInVolume === 'number') api.setCountInVolume(opts.countInVolume);
  if (externalMedia) api.setExternalMedia(externalMedia);

  _instances.set(container, api);
  _lastApi = api;

  /* ---------------- await render completion ---------------- */
  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(api); } };
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };

    if (state.loaded) { finish(); return; }

    sub(at.postRenderFinished, () => finish());
    sub(at.error, (args) => {
      fail(new Error(
        `alphaTab load failed (${args && args.type ? args.type : 'unknown'}): ` +
        `${(args && args.message) || 'error'}${args && args.detail ? ' — ' + args.detail : ''}`
      ));
    });
    // watchdog: if nothing happens (e.g. network hang), don't hang forever
    setTimeout(() => {
      if (!settled) fail(new Error('alphaTab load timed out after 60s'));
    }, 60000);
  });

  // snapshot the initially rendered tracks so showTrack() toggles are incremental
  try { state.visible = at.tracks ? at.tracks.slice() : (state.score ? state.score.tracks.slice() : []); }
  catch (e) { state.visible = []; }

  return api;
}

/** Load a Guitar Pro / MusicXML / Capella file from a URL and render it. */
export async function load(fileUrl, container, opts = {}) {
  return init({ file: fileUrl }, container, opts);
}

/** Render an alphaTex string (Backline tabOverrideTex). */
export async function loadTex(tex, container, opts = {}) {
  return init({ tex }, container, opts);
}

/**
 * The full module surface as a single const (per SPEC contract).
 *
 * Bar-click helpers at module level: AT.onBarClick receives clicks from every
 * loaded instance; AT.highlightBars/AT.clearBars route to the most recently
 * loaded instance (per-instance versions live on the AT.load() api object).
 */
export const AT = {
  load, loadTex, AT_VERSION, AT_CDN_URL, SOUND_FONT_URL, midiToNoteName,
  onBarClick(fn) {
    if (typeof fn !== 'function') throw new Error('AT.onBarClick: callback function required');
    _globalBarClickSubs.add(fn);
    return () => { _globalBarClickSubs.delete(fn); };
  },
  highlightBars(fromBar, toBar) {
    return _lastApi ? _lastApi.highlightBars(fromBar, toBar) : false;
  },
  clearBars() {
    if (_lastApi) _lastApi.clearBars();
  },
};

export default AT;

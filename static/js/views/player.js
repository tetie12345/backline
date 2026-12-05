// Play view: runs a setlist (or one song) as a practice ceremony:
// tune-check → pause → count-in → synced playback, with loop, A/B loop, notes mode.
import { API, store, toast, fmtTime, tuningName, sameTuning } from '../api.js';
import { navigate, openModal, closeModal } from '../app.js';
import { AT } from '../tabs/alphatab.js';
import { Metronome } from '../audio/metronome.js';
import { Tuner } from '../audio/tuner.js';
import { mountTuner } from '../audio/tuner-panel.js';
import { renderChordsCard, chordsAvailable } from './chords.js';

const S = {  // player state (module-level, survives re-navigation within a session)
  setlistId: null,
  mode: 'setlist',          // 'setlist' | 'single'
  songIdx: 0,
  phase: 'idle',            // idle | pause | tuning | countin | playing | done
  atApi: null,
  audio: null,              // HTMLAudioElement
  offsetMs: 0,
  loopSong: false,
  loopA: null, loopB: null, // seconds
  metronome: null,
  metroGain: null,
  notesOpen: true,
  raf: 0,
  curSong: null,
};

export function renderPlayer(host, setlistId, opts = {}) {
  S.setlistId = setlistId || null;
  if (setlistId) {
    const sl = store.setlist(setlistId);
    S.mode = sl ? 'setlist' : 'single';
  }
  host.innerHTML = `
    <div id="player-grid">
      <div id="player-main">
        <div class="card" id="now-panel">
          <div id="now-title">Nothing playing</div>
          <div id="now-artist"></div>
          <div id="now-meta"></div>
          <div id="progress-wrap">
            <div id="progress-bar"><div id="progress-fill"></div></div>
            <div id="progress-times"><span id="t-cur">0:00</span><span id="t-total">--:--</span></div>
          </div>
          <div id="transport">
            <button class="btn primary" id="tr-play">▶ Start</button>
            <button class="btn" id="tr-pause">⏸ Pause</button>
            <button class="btn" id="tr-next">⏭ Next song</button>
            <button class="btn" id="tr-stop">⏹ Stop</button>
            <span id="beat-dot" title="metronome beat" style="width:14px;height:14px;border-radius:50%;background:var(--bg3);border:1px solid var(--line);display:inline-block;transition:transform .05s, background .05s"></span>
            <span class="grow"></span>
            <button class="btn toggle-btn" id="tr-loop" title="loop this song (L)">🔁 Loop song</button>
            <span id="tr-speed-box" title="practice tempo — slows the audio for practicing, pitch preserved" style="display:inline-flex;align-items:center;gap:2px">
              <button class="btn small" id="tr-speed-down" title="slower">−</button>
              <button class="btn" id="tr-speed" style="min-width:56px">100%</button>
              <button class="btn small" id="tr-speed-up" title="faster">+</button>
            </span>
            <button class="btn toggle-btn" id="tr-a" title="set loop start — press again to clear the loop">A</button>
            <button class="btn toggle-btn" id="tr-b" title="set loop end">B</button>
            <button class="btn toggle-btn" id="tr-barloop" title="loop by bars: click the start bar, then the end bar in the tab (press again to clear)">▮▯ Bar loop</button>
            <button class="btn" id="tr-offset-title" title="tab/audio sync offset — adjusts when the tab cursor runs ahead or behind the audio">sync <span id="tr-offset">0ms</span></button>
            <button class="btn small" id="tr-offset-minus" title="cursor later / audio earlier (←)">−</button>
            <button class="btn small" id="tr-offset-plus" title="cursor earlier / audio later (→)">+</button>
          </div>
        </div>
        <div id="tab-container"><div class="at-loading">Load a song to see its tab here.</div></div>
      </div>
      <div id="player-side">
        <div class="card">
          <div class="section-h">Setlist</div>
          <div id="pl-list"></div>
        </div>
        <div class="card" id="notes-card">
          <div class="section-h">Notes <span style="text-transform:none;letter-spacing:0">— press <kbd>N</kbd> during playback to note the moment</span></div>
          <button class="btn small" id="note-add">＋ Note at current time</button>
          <div class="notes-list" id="notes-list" style="margin-top:8px"></div>
        </div>
        <div class="card" id="chords-card" style="display:none">
          <div class="section-h">Chords & lyrics</div>
          <div id="chords-host" style="margin-top:8px"></div>
        </div>
        <div class="card">
          <div class="section-h">Shortcuts</div>
          <div style="color:var(--dim);font-size:.85rem;line-height:1.9">
            <kbd>space</kbd> play/pause · <kbd>L</kbd> loop song · <kbd>A</kbd>/<kbd>B</kbd> loop section<br>
            <kbd>N</kbd> add note · <kbd>←</kbd>/<kbd>→</kbd> nudge sync · <kbd>S</kbd> next song
          </div>
        </div>
      </div>
    </div>
    <div id="ceremony" class="hidden"></div>
  `;

  wireTransport();
  drawSetlistSidebar();
  drawNotes();
  if (S.setlistId) {
    const sl = store.setlist(S.setlistId);
    if (sl?.songIds.length) { S.songIdx = Math.min(S.songIdx, sl.songIds.length - 1); showQueuedSong(); }
  } else if (store.songs().length) {
    S.mode = 'single';
    S.setlistId = null;
    S.songIdx = 0;              // single mode walks the library via next/skip too
    S.curSong = null;
  }
  updateNowPanel();
  tickLoop();
  if (opts.autoStart && queueSongs().length) {
    startSong(S.mode === 'setlist' ? S.songIdx : 0);
  }
}

// ---------------------------------------------------------------- sidebar
function drawSetlistSidebar() {
  const host = document.getElementById('pl-list');
  const songs = queueSongs();
  if (!songs.length) {
    host.innerHTML = '<div style="color:var(--dim)">Your library is empty — add songs in the Library tab, or build a setlist first.</div>';
    return;
  }
  host.innerHTML = '';
  songs.forEach((s, i) => {
    const row = document.createElement('div');
    row.className = 'setlist-row';
    row.style.cursor = 'pointer';
    const active = S.mode === 'setlist' && i === S.songIdx;
    row.innerHTML = `<span class="num">${i + 1}</span><span class="name">${esc(s.title)}</span>`;
    if (active) row.style.borderColor = 'var(--amber-dim)';
    row.addEventListener('click', () => jumpToSong(i));
    host.appendChild(row);
  });
}

function queueSongs() {
  if (S.mode === 'setlist' && S.setlistId) {
    const sl = store.setlist(S.setlistId);
    return (sl?.songIds || []).map(id => store.song(id)).filter(Boolean);
  }
  return store.songs();
}

// ---------------------------------------------------------------- transport
function wireTransport() {
  document.getElementById('tr-play').addEventListener('click', () => togglePause());
  document.getElementById('tr-pause').addEventListener('click', togglePause);
  document.getElementById('tr-next').addEventListener('click', () => nextSong());
  document.getElementById('tr-stop').addEventListener('click', stopAll);
  document.getElementById('tr-loop').addEventListener('click', () => { S.loopSong = !S.loopSong; refreshToggles(); });
  // tempo training: 50%..125%, pitch preserved — the alphaTab external-media
  // handler follows audio.playbackRate automatically (ratechange listener)
  const SPEEDS = [0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 1, 1.1, 1.25];
  S.speedIdx = SPEEDS.indexOf(1);
  const setSpeed = (i) => {
    S.speedIdx = Math.max(0, Math.min(SPEEDS.length - 1, i));
    const v = SPEEDS[S.speedIdx];
    if (S.audio) { try { S.audio.preservesPitch = true; S.audio.playbackRate = v; } catch {} }
    document.getElementById('tr-speed').textContent = Math.round(v * 100) + '%';
    document.getElementById('tr-speed').classList.toggle('active', v !== 1);
  };
  document.getElementById('tr-speed-down').addEventListener('click', () => setSpeed(S.speedIdx - 1));
  document.getElementById('tr-speed-up').addEventListener('click', () => setSpeed(S.speedIdx + 1));
  S._applySpeed = setSpeed;
  setSpeed(S.speedIdx);
  document.getElementById('tr-a').addEventListener('click', () => {
    if (S.loopA != null) {           // A is a toggle: press again to clear the loop
      S.loopA = S.loopB = null;
      toast('Loop cleared');
      refreshToggles();
      return;
    }
    S.loopA = curAudioTime();
    toast('Loop start: ' + fmtTime(S.loopA) + (S.loopB != null ? '' : ' — press B to set the end'));
    refreshToggles();
  });
  document.getElementById('tr-b').addEventListener('click', () => {
    if (S.loopA == null) return toast('Set A first', true);
    S.loopB = curAudioTime();
    if (S.loopB <= S.loopA) return toast('B must be after A', true);
    toast(`Looping ${fmtTime(S.loopA)}–${fmtTime(S.loopB)}`);
    refreshToggles();
  });
  // ---- bar-click section loop: arm, then click start bar + end bar in the tab ----
  S._barLoopArm = null; // null | 'a' | 'b'
  document.getElementById('tr-barloop').addEventListener('click', () => {
    if (S._barLoopArm) { // toggle off: clear everything
      S._barLoopArm = null;
      S._barLoopBars = null;
      S.loopA = S.loopB = null;
      try { S.atApi?.clearBars?.(); } catch {}
      toast('Bar loop cleared');
      refreshToggles();
      return;
    }
    S._barLoopArm = 'a';
    S._barLoopBars = null;
    S.loopA = S.loopB = null;
    try { S.atApi?.clearBars?.(); } catch {}
    toast('Bar loop: click the FIRST bar of the section in the tab');
    refreshToggles();
  });
  const unsubBarClick = AT.onBarClick(({ barIndex, startMs, endMs }) => {
    if (!S._barLoopArm || S.phase !== 'playing') return;
    if (S._barLoopArm === 'a') {
      S._barLoopArm = 'b';
      S._barLoopBars = [barIndex];
      S.loopA = startMs / 1000;
      try { S.atApi?.highlightBars(barIndex, barIndex); } catch {}
      toast(`Bar loop start: bar ${barIndex + 1} — now click the LAST bar`);
    } else if (S._barLoopArm === 'b') {
      const a = S._barLoopBars[0];
      if (barIndex < a) return toast('End bar must come after the start bar', true);
      S._barLoopBars = [a, barIndex];
      S._barLoopArm = null;
      S.loopB = endMs / 1000;
      try { S.atApi?.highlightBars(a, barIndex); } catch {}
      toast(`Bar loop: bars ${a + 1}–${barIndex + 1} (${fmtTime(S.loopA)}–${fmtTime(S.loopB)})`);
    }
    refreshToggles();
  });
  window.addEventListener('pagehide', () => { try { unsubBarClick(); } catch {} });
  document.getElementById('tr-offset-plus').addEventListener('click', () => nudgeOffset(50));
  document.getElementById('tr-offset-minus').addEventListener('click', () => nudgeOffset(-50));
  document.getElementById('progress-bar').addEventListener('click', e => {
    const bar = document.getElementById('progress-bar');
    const frac = (e.clientX - bar.getBoundingClientRect().left) / bar.clientWidth;
    seekTo(frac * totalDuration());
  });
  document.getElementById('note-add').addEventListener('click', addNoteHere);

  document.addEventListener('keydown', onKey);
}

function refreshToggles() {
  document.getElementById('tr-loop').classList.toggle('active', S.loopSong);
  document.getElementById('tr-a').classList.toggle('active', S.loopA != null);
  document.getElementById('tr-b').classList.toggle('active', S.loopB != null);
  document.getElementById('tr-offset').textContent = (S.offsetMs > 0 ? '+' : '') + S.offsetMs + 'ms';
}

function onKey(e) {
  if (['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
  if (document.getElementById('view')?._playerActive === false) return;
  const k = e.key.toLowerCase();
  if (k === ' ') { e.preventDefault(); togglePause(); }
  else if (k === 'l') { S.loopSong = !S.loopSong; refreshToggles(); }
  else if (k === 'a') { document.getElementById('tr-a').click(); }
  else if (k === 'b') { document.getElementById('tr-b').click(); }
  else if (k === 'n') { addNoteHere(); }
  else if (k === 'arrowleft') { nudgeOffset(e.shiftKey ? -5 : -50); }
  else if (k === 'arrowright') { nudgeOffset(e.shiftKey ? 5 : 50); }
  else if (k === 's') { nextSong(); }
}

// ---------------------------------------------------------------- song flow
function showQueuedSong() {
  const songs = queueSongs();
  S.curSong = songs[S.songIdx] || null;
  S.offsetMs = S.curSong?.audioOffsetMs || 0;
  S.loopA = S.loopB = null;
  refreshToggles();
  loadTabFor(S.curSong);
  drawNotes();
  updateNowPanel();
  drawSetlistSidebar();
  // chords & lyrics card (only for Songsterr-backed songs)
  const cc = document.getElementById('chords-card');
  const ch = document.getElementById('chords-host');
  if (cc && ch) {
    if (S.curSong && chordsAvailable(S.curSong)) {
      cc.style.display = '';
      renderChordsCard(ch, S.curSong);
    } else {
      cc.style.display = 'none';
      ch.innerHTML = '';
    }
  }
}

function jumpToSong(i) {
  stopPlayback();
  S.songIdx = i;
  showQueuedSong();
}

function startSong(idx) {
  const songs = queueSongs();
  if (!songs.length) return toast('No songs to play — add some in the Library', true);
  if (idx === 0) { S._runLog = []; S._tuningChanges = 0; S._skipPending = false; S._reported = false; }
  S.songIdx = idx;
  S.curSong = songs[idx];
  showQueuedSong();
  const prev = idx > 0 ? songs[idx - 1] : null;
  const needTuning = prev && !sameTuning(prev.tuning, S.curSong.tuning);
  runCeremony(S.curSong, needTuning);
}

function runCeremony(song, needTuning) {
  const c = document.getElementById('ceremony');
  const sl = S.mode === 'setlist' ? store.setlist(S.setlistId) : null;
  const settings = sl?.settings || { pauseSec: 8, countInBars: 1, metronome: true, metronomeDuringSong: false, autoStartAfterTuning: true };

  const proceed = async () => {
    if (settings.pauseSec > 0) await showPause(song, settings.pauseSec);
    if (needTuning) await showTuner(song, settings);
    await showCountIn(song, settings);
    c.classList.add('hidden');
    await beginPlayback(song, settings);
  };

  c.classList.remove('hidden');
  c.innerHTML = '<div style="color:var(--dim)">Preparing…</div>';
  ceremonyChrome();
  proceed().catch(e => { c.classList.add('hidden'); toast(e.message, true); });
}

/** The ceremony's always-reachable escape hatch (re-added after each screen render). */
function ceremonyChrome() {
  const c = document.getElementById('ceremony');
  const skip = document.createElement('button');
  skip.className = 'btn ghost';
  skip.id = 'cer-skip-song';
  skip.textContent = '⏭ Skip song';
  skip.style.position = 'fixed';
  skip.style.bottom = '26px';
  skip.style.right = '30px';
  skip.style.zIndex = '45';
  skip.addEventListener('click', () => {
    c.classList.add('hidden');
    stopPlayback();
    S.phase = 'idle';
    S._skipPending = true;
    nextSong();
  });
  c.appendChild(skip);
}

function showPause(song, sec) {
  return new Promise(resolve => {
    const c = document.getElementById('ceremony');
    const sl = S.mode === 'setlist' ? store.setlist(S.setlistId) : null;
    const next = nextSongInfo();
    c.innerHTML = `
      <div class="wait-title">Waiting for the next song…</div>
      <div class="wait-next">Next up: <strong>${esc(song.title)}</strong>${song.artist ? ' — ' + esc(song.artist) : ''}
        <br>tuning: <span class="tuning-badge">${tuningName(song.tuning)}</span>
        ${next ? `<br><span style="font-size:.85rem">after that: ${esc(next.title)}</span>` : ''}</div>
      <div id="pause-timer">${sec}</div>
      <button class="btn primary" id="pause-skip">Start now →</button>
    `;
    document.getElementById('pause-skip').addEventListener('click', () => { clearInterval(t); resolve(); });
    ceremonyChrome();
    let left = sec;
    const t = setInterval(() => {
      left -= 1;
      const el = document.getElementById('pause-timer');
      if (el) el.textContent = Math.max(0, left);
      if (left <= 0) { clearInterval(t); resolve(); }
    }, 1000);
  });
}

function nextSongInfo() {
  const songs = queueSongs();
  return songs[S.songIdx + 1] || null;
}

function showTuner(song, settings) {
  return new Promise(resolve => {
    S._tuningChanges = (S._tuningChanges || 0) + 1;
    const c = document.getElementById('ceremony');
    const target = (song.tuning || []).slice(); // e.g. ["E2","A2","D3","G3","B3","E4"]
    c.innerHTML = `
      <div class="wait-title">Tuning change</div>
      <div class="wait-next">This song needs a different tuning than the one before.<br>
        Plug in or unmute, pick each string a few times — its box lights up when it's in tune.</div>
      <div id="tuner-panel" style="display:flex;flex-direction:column;gap:14px;align-items:center;padding:18px;background:var(--panel);border:1px solid var(--line);border-radius:12px;min-width:420px">
        <div id="tuner-mount" style="display:flex;flex-direction:column;gap:14px;min-width:380px"></div>
        <div style="display:flex;gap:8px;align-items:center">
          <button class="btn small" id="tuner-mark">All tuned ✓</button>
          <button class="btn small ghost" id="tuner-skip">Skip tuner →</button>
          <span style="color:var(--dim);font-size:.85rem">or press <kbd>Enter</kbd></span>
        </div>
      </div>
      ${settings.autoStartAfterTuning ? '<div style="color:var(--dim);font-size:.85rem">The song starts automatically once every string matches.</div>' : ''}
    `;
    const finish = () => {
      document.removeEventListener('keydown', enterHandler);
      if (ctrl) ctrl.stop();
      resolve();
    };
    document.getElementById('tuner-skip').addEventListener('click', finish);
    document.getElementById('tuner-mark').addEventListener('click', finish);
    const enterHandler = (e) => {
      if (e.key === 'Enter' && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) finish();
    };
    document.addEventListener('keydown', enterHandler);

    const auto = settings.autoStartAfterTuning ? () => finish() : null;
    let ctrl = mountTuner(document.getElementById('tuner-mount'), { tuning: target, onAllDone: auto });
    ceremonyChrome();
  });
}

function showCountIn(song, settings) {
  return new Promise(resolve => {
    const bars = settings.countInBars ?? 1;
    if (!bars) return resolve();
    const bpm = song.tempoBpm || S.atApi?.tempoBpm?.() || 120;
    const c = document.getElementById('ceremony');
    c.innerHTML = `
      <div class="wait-title">Getting ready…</div>
      <div class="wait-next"><strong>${esc(song.title)}</strong> · ${bpm} BPM · ${bars} bar${bars === 1 ? '' : 's'} count-in</div>
      <div id="countin-number"></div>
      <button class="btn ghost" id="ci-skip">Skip count-in</button>
    `;
    let cancelled = false;
    document.getElementById('ci-skip').addEventListener('click', () => { cancelled = true; try { m.stop(); } catch {} resolve(); });
    ceremonyChrome();
    const m = new Metronome(bpm, { sound: settings.metronomeSound || 'click', volume: settings.metronomeVolume ?? 0.9 });
    const beats = bars * 4;
    let heard = 0;
    m.onTick((i, total) => {
      const el = document.getElementById('countin-number');
      if (el) el.textContent = String(beats - i);
      pulseBeat(i % 4 === 0);
    });
    m.start({ bars }).then(() => { if (!cancelled) resolve(); }).catch(() => resolve());
  });
}

async function beginPlayback(song, settings) {
  document.getElementById('now-title').textContent = song.title;
  document.getElementById('now-artist').textContent = song.artist || '';
  document.getElementById('tr-play').textContent = '▶ Playing';
  if (!song.audioFile) {
    // No synth playback by design: Backline always plays the full recording
    // (tabs are a synced visual guide). A song without audio can't be practiced
    // here — warn and move on to the next one.
    document.getElementById('tr-play').textContent = '▶ Start';
    toast(`“${song.title}” has no audio — add it in the Library (Spotify link or file). Skipping.`, true);
    S.phase = 'idle';
    if (S.mode === 'setlist') setTimeout(() => nextSong(), 1800);
    return;
  }
  ensureAudio(song);
  S.audio.src = API.mediaUrl(song.audioFile);
  // re-apply the practice tempo for the new song
  if (S._applySpeed && S.speedIdx != null) S._applySpeed(S.speedIdx);
  // practice stats (before the metadata await so failed loads still count)
  song.playCount = (song.playCount || 0) + 1;
  song.lastPracticedAt = Date.now();
  S.playedSecBase = song.secondsPracticed || 0;
  S.playedAccum = 0;
  S.playedAtMark = null;
  store.save();
  await new Promise(r => {
    S.audio.addEventListener('loadedmetadata', r, { once: true });
    S.audio.addEventListener('error', () => { toast('Audio failed to load — check the file in the Library', true); r(); }, { once: true });
    S.audio.load();
  });
  S.audio.currentTime = 0;
  // hand the cursor to alphaTab's external-media wiring; offset included
  try { S.atApi?.setExternalOffsetMs?.(S.offsetMs); } catch {}
  S.audio.play().catch(() => {
    // transient-activation edge: if the gesture expired during the ceremony,
    // retry shortly after (Electron's autoplay policy normally allows this)
    setTimeout(() => { try { S.audio.play().catch(() => {}); } catch {} }, 400);
  });
  S.phase = 'playing';
  // metronome during song — clicks + visible beat pulse
  stopSongMetronome();
  if (settings.metronomeDuringSong) {
    const bpm = song.tempoBpm || S.atApi?.tempoBpm?.() || 120;
    S.songMetronome = new Metronome(bpm, { sound: settings.metronomeSound || 'click', volume: settings.metronomeVolume ?? 0.9 });
    S.songMetronome.onTick((i, total, down) => pulseBeat(down));
    S.songMetronome.start({ bars: 0, loop: true }).catch(() => {});
  }
  updateNowPanel();
}

let _beatTimer = 0;
function pulseBeat(down) {
  const dot = document.getElementById('beat-dot');
  if (!dot) return;
  dot.style.background = down ? 'var(--amber)' : 'var(--blue)';
  dot.style.borderColor = dot.style.background;
  dot.style.transform = 'scale(1.5)';
  clearTimeout(_beatTimer);
  _beatTimer = setTimeout(() => {
    dot.style.background = 'var(--bg3)';
    dot.style.borderColor = 'var(--line)';
    dot.style.transform = 'scale(1)';
  }, 120);
}

// ---------------------------------------------------------------- audio + sync
function ensureAudio(song) {
  if (!S.audio) {
    S.audio = new Audio();
    S.audio.addEventListener('ended', () => onSongEnded());
    S.audio.addEventListener('timeupdate', () => drawProgress());
  }
  S.audio.playbackRate = 1;
}

function curAudioTime() {
  if (S.audio && S.audio.duration) return S.audio.currentTime;
  return S.atApi?.positionSeconds?.() ?? 0;
}
function totalDuration() {
  if (S.audio && S.audio.duration) return S.audio.duration;
  return S.atApi?.durationMs?.() / 1000 ?? 0;
}

function tickLoop() {
  const step = () => {
    if (document.getElementById('tab-container')) {
      drawProgress();
      checkAbLoop();
      autoScrollTab();
      playbackWatchdog();
    }
    S.raf = requestAnimationFrame(step);
  };
  cancelAnimationFrame(S.raf);
  S.raf = requestAnimationFrame(step);
}

// self-healing: if we think we're playing but the audio is paused/stalled,
// nudge it back to life. Guards against autoplay-policy quirks, external-media
// races and the like — the show must go on.
let _lastAudioT = -1;
let _lastAdvanceAt = 0;
function playbackWatchdog() {
  if (S.phase !== 'playing' || !S.audio || !S.audio.duration) return;
  const now = performance.now();
  const t = S.audio.currentTime;
  // practice stats: accumulate played seconds into the song (flushed ~10s)
  if (S.curSong) {
    const add = (now - (S.playedAtMark || now)) / 1000;
    S.playedAtMark = now;
    if (add > 0 && add < 2 && S.audio && !S.audio.paused) {
      S.playedAccum = (S.playedAccum || 0) + add;
      S.curSong.secondsPracticed = Math.round((S.playedSecBase || 0) + S.playedAccum);
      S._statsDirty = true;
    }
  }
  if (S._statsDirty && !_statsFlushAt) _statsFlushAt = now;
  if (S._statsDirty && now - (_statsFlushAt || 0) > 10000) {
    _statsFlushAt = now;
    S._statsDirty = false;
    store.save();
  }
  if (t !== _lastAudioT) { _lastAudioT = t; _lastAdvanceAt = now; return; }
  if (now - _lastAdvanceAt > 2500) {
    _lastAdvanceAt = now;
    if (S.audio.paused) S.audio.play().catch(() => {});
  }
}
let _statsFlushAt = 0;

/** flush accumulated practice seconds immediately (on stop / next song) */
function flushStats() {
  if (S._statsDirty && S.curSong) {
    S._statsDirty = false;
    store.save();
  }
}

let _lastAutoScroll = 0;
function autoScrollTab() {
  // keep the tab cursor visible while playing (external-media mode does not
  // engage alphaTab's own auto-scroll reliably). alphaTab's scroll container
  // is div.alphaTab inside our container; the moving highlight is .at-cursor-bar.
  if (S.phase !== 'playing') return;
  const now = performance.now();
  if (now - _lastAutoScroll < 120) return;   // throttle: smooth but cheap
  const box = document.getElementById('tab-container');
  if (!box) return;
  const scroller = box.querySelector('.alphaTab') || box;
  if (scroller.scrollWidth <= scroller.clientWidth + 10) return; // nothing to scroll
  const cursor = box.querySelector('.at-cursor-bar') || box.querySelector('[class*="cursor"]');
  if (!cursor) return;
  const cr = cursor.getBoundingClientRect();
  const sr = scroller.getBoundingClientRect();
  if (!cr.width && !cr.height) return;
  const rel = cr.left - sr.left;
  const zoneEnd = sr.width * 0.55;
  if (rel > zoneEnd) {
    scroller.scrollLeft += rel - sr.width * 0.28;
    _lastAutoScroll = now;
  } else {
    _lastAutoScroll = now;
  }
}

function drawProgress() {
  const cur = curAudioTime(), tot = totalDuration();
  document.getElementById('t-cur').textContent = fmtTime(cur);
  document.getElementById('t-total').textContent = fmtTime(tot);
  const pct = tot ? Math.min(100, (cur / tot) * 100) : 0;
  document.getElementById('progress-fill').style.width = pct + '%';
  // A/B markers
  const bar = document.getElementById('progress-bar');
  for (const [v, cls] of [[S.loopA, 'ab-a'], [S.loopB, 'ab-b']]) {
    let m = bar.querySelector('.' + cls);
    if (v != null && tot) {
      if (!m) { m = document.createElement('div'); m.className = 'ab-marker ' + cls; bar.appendChild(m); }
      m.style.left = (v / tot * 100) + '%';
    } else if (m) m.remove();
  }
}

function checkAbLoop() {
  if (S.loopA == null || S.loopB == null) return;
  const t = curAudioTime();
  if (t >= S.loopB) seekTo(S.loopA);
}

function seekTo(sec) {
  if (S.audio && S.audio.duration) S.audio.currentTime = Math.max(0, Math.min(S.audio.duration, sec));
  else S.atApi?.seekMs?.(sec * 1000);
  drawProgress();
}

function togglePause() {
  if (S.phase === 'playing') {
    if (S.audio && S.audio.duration && !S.audio.paused) {
      S.audio.pause();
      S.phase = 'paused';
      const p = document.getElementById('tr-play'); if (p) p.textContent = '▶ Resume';
    }
  } else if (S.phase === 'paused') {
    if (S.audio && S.audio.duration) S.audio.play();
    S.phase = 'playing';
    const p = document.getElementById('tr-play'); if (p) p.textContent = '▶ Playing';
  } else if (S.curSong) {
    startSong(S.songIdx);
  }
}

function nudgeOffset(d) {
  S.offsetMs += d;
  refreshToggles();
  try { S.atApi?.setExternalOffsetMs?.(S.offsetMs); } catch {}
  if (S.curSong && S.offsetMs !== S.curSong.audioOffsetMs) {
    S.curSong.audioOffsetMs = S.offsetMs;
    store.save(); // persist calibration
  }
}

// ---------------------------------------------------------------- end of song
function onSongEnded() {
  if (S.loopSong) { seekTo(S.loopA ?? 0); if (S.audio) S.audio.play(); return; }
  nextSong(true);
}

function nextSong(fromEnded = false) {
  flushStats();
  const songs = queueSongs();
  if (!songs.length) { stopAll(); return; }
  if (S.songIdx >= songs.length - 1) {
    const label = S.mode === 'setlist' ? 'Setlist finished 🎸' : 'End of queue 🎸';
    // collect the last song's run entry (honoring a pending skip), then report
    collectRunEntry(!!S._skipPending);
    S._skipPending = false;
    if (S.mode === 'setlist') {
      const sl = store.setlist(S.setlistId);
      if (sl) { sl.runCount = (sl.runCount || 0) + 1; sl.lastRunAt = Date.now(); store.save(); }
      showRunReport(sl);
    } else {
      toast(label);
    }
    stopAll();
    return;
  }
  collectRunEntry(!!S._skipPending);
  S._skipPending = false;
  S.songIdx += 1;
  startSong(S.songIdx);
}

/** push {title, seconds, skipped} for the just-played song into the run log */
function collectRunEntry(skipped) {
  if (!S._runLog) S._runLog = [];
  const s = S.curSong;
  if (!s) return;
  S._runLog.push({
    title: s.title,
    seconds: Math.max(0, Math.round((s.secondsPracticed || 0) - (S.playedSecBase || 0))),
    skipped,
  });
}

/** end-of-setlist summary modal + practice log entry */
function showRunReport(sl) {
  if (S._reported) return;
  S._reported = true;
  const log = S._runLog || [];
  const total = log.reduce((a, e) => a + e.seconds, 0);
  const skipped = log.filter(e => e.skipped).length;
  store.state.practiceLog = store.state.practiceLog || [];
  store.state.practiceLog.push({ at: Date.now(), setlist: sl?.name || '?', seconds: total, songs: log.length, skipped });
  if (store.state.practiceLog.length > 100) store.state.practiceLog = store.state.practiceLog.slice(-100);
  store.save();
  const rows = log.map(e => `<div style="display:flex;justify-content:space-between;gap:12px;padding:3px 0;border-bottom:1px solid var(--line)">
      <span>${esc(e.title)}${e.skipped ? ' <span style="color:var(--dim)">(skipped)</span>' : ''}</span>
      <span style="font-family:monospace">${e.skipped ? '—' : fmtTime(e.seconds)}</span>
    </div>`).join('');
  openModal(`
    <h2 style="margin:0 0 4px">Practice report — ${esc(sl?.name || '')}</h2>
    <div style="color:var(--dim);margin-bottom:12px">${log.length - skipped} of ${log.length} songs played ·
      ${fmtTime(total)} on the instrument · ${S._tuningChanges || 0} tuning change${(S._tuningChanges || 0) === 1 ? '' : 's'} ·
      saved to your practice log</div>
    <div style="max-height:46vh;overflow:auto">${rows}</div>
    <div style="margin-top:14px;text-align:right"><button class="btn primary" id="rr-close">Nice 🤘</button></div>
  `);
  document.getElementById('rr-close').addEventListener('click', closeModal);
}

function stopPlayback() {
  flushStats();
  if (S.audio) { S.audio.pause(); S.audio.currentTime = 0; }
  try { S.atApi?.pause?.(); } catch {}
  stopSongMetronome();
  S.phase = 'idle';
  document.getElementById('tr-play').textContent = '▶ Start';
}

function stopAll() {
  stopPlayback();
  S.loopA = S.loopB = null;
  refreshToggles();
  updateNowPanel();
  document.getElementById('ceremony').classList.add('hidden');
}

function stopSongMetronome() {
  try { S.songMetronome?.stop(); } catch {}
  S.songMetronome = null;
}

// ---------------------------------------------------------------- now panel
function updateNowPanel() {
  const s = S.curSong;
  const t = document.getElementById('now-title');
  const a = document.getElementById('now-artist');
  const m = document.getElementById('now-meta');
  const n = document.getElementById('next-line') || (() => { const d = document.createElement('div'); d.id = 'next-line'; document.getElementById('now-panel').appendChild(d); return d; })();
  if (!s) {
    t.textContent = 'Ready to practice';
    a.textContent = 'Pick a song from the list on the right, or load a setlist.';
    m.innerHTML = ''; n.innerHTML = '';
    document.getElementById('t-total').textContent = '--:--';
    return;
  }
  t.textContent = s.title;
  a.textContent = s.artist || '';
  m.innerHTML = `
    <span>⏱ ${fmtTime(s.duration || totalDuration())}</span>
    <span class="tuning-badge">🎯 ${tuningName(s.tuning)}</span>
    ${s.audioFile ? '<span>audio ✓</span>' : '<span style="color:var(--amber)">tab synth only</span>'}
    ${s.notes?.length ? `<span>${s.notes.length} notes</span>` : ''}
  `;
  const next = nextSongInfo();
  n.innerHTML = S.mode === 'setlist' && next
    ? `Up next: <strong>${esc(next.title)}</strong> ${next.tuning && !sameTuning(s.tuning, next.tuning) ? `<span class="badge warn">tuning change → ${tuningName(next.tuning)}</span>` : ''}`
    : (S.mode === 'setlist' ? '<em>last song of the setlist</em>' : '');
}

// ---------------------------------------------------------------- notes
function addNoteHere() {
  if (!S.curSong) return toast('Load a song first', true);
  const t = curAudioTime();
  const note = { id: store.newId(), t: Math.round(t * 10) / 10, text: '' };
  S.curSong.notes.push(note);
  store.save();
  drawNotes(note.id);
}

function drawNotes(editId = null) {
  const s = S.curSong;
  const host = document.getElementById('notes-list');
  if (!host) return;
  host.innerHTML = '';
  if (!s || !s.notes?.length) {
    host.innerHTML = '<div style="color:var(--dim)">No notes yet. Add them while the song plays — they jump back to the moment when clicked.</div>';
    return;
  }
  for (const n of [...s.notes].sort((a, b) => a.t - b.t)) {
    const row = document.createElement('div');
    row.className = 'note-row';
    if (n.id === editId) {
      row.innerHTML = `<span class="note-time">${fmtTime(n.t)}</span><input type="text" value="${esc(n.text)}" placeholder="what happens here?">
        <span class="note-actions"><button class="btn small primary save-n">save</button></span>`;
      const inp = row.querySelector('input');
      inp.focus();
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') { n.text = inp.value; store.save().then(() => drawNotes()); } });
      row.querySelector('.save-n').addEventListener('click', () => { n.text = inp.value; store.save().then(() => drawNotes()); });
    } else {
      row.innerHTML = `<span class="note-time" title="click to jump here">${fmtTime(n.t)}</span><span class="note-text">${esc(n.text) || '<em style="color:var(--dim)">empty</em>'}</span>
        <span class="note-actions">
          <button class="btn small ghost edit-n">✎</button>
          <button class="btn small ghost danger del-n">✕</button>
        </span>`;
      row.querySelector('.note-time').addEventListener('click', () => seekTo(n.t));
      row.querySelector('.note-text').addEventListener('click', () => seekTo(n.t));
      row.querySelector('.edit-n').addEventListener('click', () => drawNotes(n.id));
      row.querySelector('.del-n').addEventListener('click', async () => {
        s.notes = s.notes.filter(x => x !== n);
        await store.save(); drawNotes();
      });
    }
    host.appendChild(row);
  }
}

// ---------------------------------------------------------------- tab loading
async function loadTabFor(song) {
  const box = document.getElementById('tab-container');
  if (!song || (!song.tabFile && !song.tabOverrideTex)) {
    box.innerHTML = '<div class="at-loading">No tab for this song.</div>';
    S.atApi = null;
    return;
  }
  box.innerHTML = `
    <div style="color:var(--dim);padding:10px 0 4px">Loading tab…</div>
    <div class="progress-row" style="margin-top:0"><div class="progress-track"><div class="progress-fill indet"></div></div></div>`;
  try {
    // fresh container so alphaTab re-inits cleanly
    box.innerHTML = '';
    const holder = document.createElement('div');
    box.appendChild(holder);
    if (S.atApi) { try { S.atApi.destroy?.(); } catch {} S.atApi = null; }
    const hasAudio = !!song.audioFile;
    if (hasAudio) ensureAudio(song);           // element must exist before load
    const opts = hasAudio
      ? { externalMedia: S.audio, externalOffsetMs: S.offsetMs }  // native audio-driven cursor
      : {};                                                        // synth fallback drives itself
    const isTexFile = song.tabFile && /\.(tex|atx)$/i.test(song.tabFile);
    if (song.tabOverrideTex || isTexFile) {
      let tex = song.tabOverrideTex;
      if (!tex) tex = await (await fetch(API.mediaUrl(song.tabFile))).text();
      S.atApi = await AT.loadTex(tex, holder, opts);
    } else {
      S.atApi = await AT.load(API.mediaUrl(song.tabFile), holder, opts);
    }
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('tab render timed out')), 30000);
      S.atApi.on('loaded', () => { clearTimeout(t); res(); });
      S.atApi.on('error', e => { clearTimeout(t); rej(new Error(e?.message || 'tab render error')); });
    });
    // show only the picked track
    const trackId = song.tabSource?.trackId;
    if (trackId != null) { try { S.atApi.showOnlyTrack(trackId); } catch {} }
    updateNowPanel();
  } catch (e) {
    box.innerHTML = `<div class="at-loading" style="color:var(--red)">Tab failed to load: ${esc(e.message)}</div>`;
    S.atApi = null;
  }
}

function esc(s) { return (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// debug/diagnostics handle (used by tests; harmless in production)
window._backlinePlayer = S;
window._backlinePlayerApi = { startSong, jumpToSong, nextSong, stopAll };

// Reusable tuner panel: string cells with live cents feedback + mic listening.
// Used by the ceremony's tuning-change screen AND the standalone 🎯 Tuner
// (top-bar button). Exports mountTuner(host, opts) -> controller.
import { Tuner } from './tuner.js';

const COMMON_TUNINGS = {
  'Standard (E A D G B e)': ['E4', 'B3', 'G3', 'D3', 'A2', 'E2'],
  'Drop D': ['E4', 'B3', 'G3', 'D3', 'A2', 'D2'],
  'D Standard': ['E4', 'B3', 'G3', 'D3', 'A2', 'D2'],
  'Half step down': ['D#4', 'A#3', 'F#3', 'C#3', 'G#2', 'D#2'],
  'Drop C': ['D4', 'A3', 'F3', 'C3', 'G2', 'C2'],
  'Open G': ['G4', 'D3', 'G3', 'B3', 'D2', 'G2'],
};

export function commonTunings() { return COMMON_TUNINGS; }

export function mountTuner(host, { tuning, onAllDone = null } = {}) {
  host.innerHTML = `
    <div id="tp-strings" style="display:flex;gap:10px;justify-content:center"></div>
    <div id="tp-readout" style="font-family:monospace;color:var(--dim);min-height:1.5em;text-align:center">listening…</div>
  `;
  const stringsEl = host.querySelector('#tp-strings');
  const readout = host.querySelector('#tp-readout');
  const done = new Set();
  const streak = new Map();
  let display = [];
  const tuner = new Tuner();
  let stopped = false;

  function setTuning(t) {
    display = [...(t || [])];
    done.clear();
    streak.clear();
    stringsEl.innerHTML = '';
    for (const note of [...display].reverse()) {   // low string on the left
      const cell = document.createElement('div');
      cell.className = 'string-cell target';
      cell.style.cssText = 'width:74px;height:64px;flex-direction:column;gap:2px;';
      cell.innerHTML = `<strong style="font-size:1.25rem">${note}</strong>
        <span class="cents-mini" style="font-size:.75rem;color:var(--dim)">—</span>`;
      stringsEl.appendChild(cell);
    }
  }
  setTuning(tuning);

  tuner.on('pitch', (freq, note, cents) => {
    const near = Math.abs(cents);
    if (readout) {
      readout.innerHTML = `<span>${freq.toFixed(1)} Hz · playing <strong style="color:var(--text)">${note}</strong> —
        ${near < 5 ? '<span class="in-tune">in tune ✓</span>'
                   : `${cents > 0 ? 'tune <strong>down</strong> ▼' : 'tune <strong>up</strong> ▲'} ${near.toFixed(0)}¢`}</span>`;
    }
    const idx = display.findIndex(n => n === note);
    if (idx < 0) return;
    const cell = stringsEl.children[idx];
    if (!cell) return;
    const mini = cell.querySelector('.cents-mini');
    if (mini) {
      mini.textContent = `${cents > 0 ? '+' : ''}${cents.toFixed(0)}¢`;
      mini.style.color = near < 5 ? 'var(--green)' : near < 20 ? 'var(--amber)' : 'var(--red)';
    }
    cell.classList.add('heard');
    if (near < 10) {
      const n = (streak.get(note) || 0) + 1;
      streak.set(note, n);
      if (n >= 3 && !done.has(note)) {
        done.add(note);
        cell.classList.add('done');
        cell.classList.remove('heard');
        if (mini) { mini.textContent = '✓'; mini.style.color = '#0d2416'; }
      }
    } else {
      streak.set(note, 0);
    }
    if (onAllDone && done.size === display.length && display.length) onAllDone();
  });
  tuner.on('level', rms => {
    readout.style.opacity = rms > 0.005 ? 1 : 0.45;
  });
  tuner.start().catch(() => {
    readout.textContent = '⚠ microphone unavailable — tune by ear';
  });

  return {
    setTuning,
    stop() {
      if (stopped) return;
      stopped = true;
      try { tuner.stop(); } catch {}
    },
    get doneCount() { return done.size; },
    get stringCount() { return display.length; },
  };
}

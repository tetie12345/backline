// Standalone tuner: opens its own overlay with a target-tuning selector —
// reachable any time from the 🎯 button in the top bar, no tuning change needed.
import { mountTuner, commonTunings } from '../audio/tuner-panel.js';

export function openTuner(defaultTuning = null) {
  // never open twice
  if (document.getElementById('tuner-overlay')) return;

  const overlay = document.createElement('div');
  overlay.id = 'tuner-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:60;background:rgba(10,11,13,.94);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;text-align:center;';
  overlay.innerHTML = `
    <div style="font-size:1.5rem;font-weight:800">🎯 Tuner</div>
    <div style="display:flex;gap:10px;align-items:center">
      <label style="color:var(--dim)">Target tuning</label>
      <select id="tuner-tuning-select" style="min-width:220px"></select>
    </div>
    <div id="tuner-mount" style="min-width:420px;display:flex;flex-direction:column;gap:14px"></div>
    <button class="btn" id="tuner-close">Close tuner</button>
  `;
  document.body.appendChild(overlay);

  const mount = overlay.querySelector('#tuner-mount');
  const select = overlay.querySelector('#tuner-tuning-select');
  const std = commonTunings()['Standard (E A D G B e)'];
  const ctrl = mountTuner(mount, { tuning: defaultTuning || std });

  const names = Object.keys(commonTunings());
  let matched = null;
  if (defaultTuning && defaultTuning.length) {
    const norm = t => (t || []).map(x => x.replace(/\s/g, '').toUpperCase()).join(',');
    const want = norm(defaultTuning);
    matched = names.find(n => norm(commonTunings()[n]) === want);
  }
  for (const n of names) {
    const opt = document.createElement('option');
    opt.value = n;
    opt.textContent = n;
    select.appendChild(opt);
  }
  if (defaultTuning && !matched && defaultTuning.length) {
    const opt = document.createElement('option');
    opt.value = '__song';
    opt.textContent = `Song tuning: ${defaultTuning.join(' ')}`;
    opt.selected = true;
    select.insertBefore(opt, select.firstChild);
  } else if (matched) {
    select.value = matched;
  }
  select.addEventListener('change', () => {
    if (select.value === '__song') { ctrl.setTuning(defaultTuning); return; }
    ctrl.setTuning(commonTunings()[select.value]);
  });

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    ctrl.stop();
    overlay.remove();
  }
  overlay.querySelector('#tuner-close').addEventListener('click', close);
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
}

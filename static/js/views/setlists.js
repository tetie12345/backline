// Setlists view: list of setlists, editor with drag-reorder and settings.
import { store, toast, fmtTime, sameTuning, relTime } from '../api.js';
import { navigate } from '../app.js';

export function renderSetlists(host) {
  host.innerHTML = `
    <div class="page-head">
      <h1>Setlists</h1>
      <span class="spacer"></span>
      <button class="btn" id="import-setlist-btn" title="import a .backline.json export">⭱ Import</button>
      <button class="btn primary" id="new-setlist-btn">+ New setlist</button>
    </div>
    <div id="setlists-body"></div>
  `;
  document.getElementById('new-setlist-btn').addEventListener('click', () => {
    const sl = { id: store.newId(), name: 'New setlist', songIds: [], settings: { pauseSec: 8, countInBars: 1, metronome: true, metronomeDuringSong: false, autoStartAfterTuning: true, metronomeSound: 'click', metronomeVolume: 0.9 } };
    store.state.setlists.push(sl);
    store.save().then(() => drawList()).then(() => openEditor(sl.id));
  });
  document.getElementById('import-setlist-btn').addEventListener('click', importSetlist);
  drawList();
}

// ---- export / import (share a setlist + its songs as one .backline.json) ----
function exportSetlist(sl) {
  const songs = sl.songIds.map(id => store.song(id)).filter(Boolean)
    .map(s => ({ ...s, id: undefined })); // fresh ids on the importing machine
  const data = {
    app: 'backline', version: 1,
    setlist: { ...sl, id: undefined, songIds: undefined, runCount: undefined, lastRunAt: undefined },
    songs,
  };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `backline-${sl.name.replace(/[^\w.-]+/g, '_')}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast(`Exported “${sl.name}” — share the .json file`);
}

function importSetlist() {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = '.json,application/json';
  inp.style.display = 'none';
  document.body.appendChild(inp); // keep it alive while the file dialog is open
  inp.addEventListener('change', async () => {
    const f = inp.files[0]; if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (data.app !== 'backline' || !Array.isArray(data.songs) || !data.setlist) {
        throw new Error('not a Backline export file');
      }
      const idMap = new Map();
      for (const s of data.songs) {
        const fresh = store.newId();
        idMap.set(s.id, fresh);
        store.state.songs.push({ ...s, id: fresh, notes: s.notes || [] });
      }
      const sl = data.setlist;
      store.state.setlists.push({
        ...sl,
        id: store.newId(),
        songIds: (sl.songIds || []).map(id => idMap.get(id)).filter(Boolean),
        runCount: 0,
      });
      await store.save();
      drawList();
      toast(`Imported “${sl.name}” with ${data.songs.length} song${data.songs.length === 1 ? '' : 's'}`);
    } catch (e) {
      toast('Import failed: ' + e.message, true);
    } finally {
      inp.remove();
    }
  });
  inp.click();
}

function drawList() {
  const body = document.getElementById('setlists-body');
  const setlists = store.setlists();
  if (!setlists.length) {
    body.innerHTML = `<div class="empty-hint">No setlists yet.<br><br>Create one, drop songs in from your library,
      then hit <strong>Play</strong> — Backline will run the whole set with tuning breaks, count-ins and synced tabs.</div>`;
    return;
  }
  body.innerHTML = '';
  for (const sl of setlists) {
    const songs = sl.songIds.map(id => store.song(id)).filter(Boolean);
    const total = songs.reduce((a, s) => a + (s.duration || 0), 0);
    const card = document.createElement('div');
    card.className = 'card';
    card.style.marginBottom = '10px';
    card.innerHTML = `
      <div style="display:flex;align-items:center;gap:12px">
        <div style="flex:1">
          <div style="font-weight:700;font-size:1.05rem">${esc(sl.name)}</div>
          <div style="color:var(--dim);font-size:.85rem">${songs.length} song${songs.length === 1 ? '' : 's'} · ~${fmtTime(total)} ·
          pause ${sl.settings.pauseSec}s · count-in ${sl.settings.countInBars} bar${sl.settings.countInBars === 1 ? '' : 's'}${sl.settings.metronome ? ' · metronome on' : ''}${sl.runCount ? ` · played ×${sl.runCount}${sl.lastRunAt ? ' · ' + relTime(sl.lastRunAt) : ''}` : ''}</div>
        </div>
        <button class="btn primary play-btn">▶ Play setlist</button>
        <button class="btn export-btn" title="export this setlist + its songs as a .json file">⭳ Export</button>
        <button class="btn edit-btn">Edit</button>
        <button class="btn ghost danger del-btn">✕</button>
      </div>
      ${songs.length ? `<div style="color:var(--dim);font-size:.85rem;margin-top:8px">${songs.map((s, i) => `${i + 1}. ${esc(s.title)}`).join(' → ')}</div>` : ''}
    `;
    card.querySelector('.play-btn').addEventListener('click', async () => { await store.save(); navigate('player', sl.id, { autoStart: true }); });
    card.querySelector('.edit-btn').addEventListener('click', () => openEditor(sl.id));
    card.querySelector('.export-btn').addEventListener('click', () => exportSetlist(sl));
    card.querySelector('.del-btn').addEventListener('click', async () => {
      if (!confirm(`Delete setlist “${sl.name}”?`)) return;
      store.state.setlists = setlists.filter(x => x !== sl);
      await store.save(); drawList();
    });
    body.appendChild(card);
  }
}

// Metronome click voices shown in the editor; the value is what views/player.js
// passes to `new Metronome(bpm, { sound })` (see audio/metronome.js SOUND_PARAMS).
const SOUND_LABELS = { click: 'Click', woodblock: 'Woodblock', beep: 'Beep', cowbell: 'Cowbell' };

function openEditor(id) {
  const sl = store.setlist(id);
  if (!sl) return;
  drawEditor(sl);
}

function drawEditor(sl) {
  const body = document.getElementById('setlists-body');
  const inList = sl.songIds.map(id => store.song(id)).filter(Boolean);
  const available = store.songs().filter(s => !sl.songIds.includes(s.id));
  // metronome voice/volume — fall back for setlists saved before these existed
  const metroSound = SOUND_LABELS[sl.settings.metronomeSound] ? sl.settings.metronomeSound : 'click';
  const mv = sl.settings.metronomeVolume;
  const metroVolume = typeof mv === 'number' && Number.isFinite(mv) ? Math.min(1, Math.max(0, mv)) : 0.9;
  const soundOpts = Object.entries(SOUND_LABELS)
    .map(([v, lbl]) => `<option value="${v}"${v === metroSound ? ' selected' : ''}>${lbl}</option>`).join('');
  body.innerHTML = `
    <div class="page-head">
      <button class="btn ghost" id="sl-back">← All setlists</button>
      <input type="text" id="sl-name" value="${esc(sl.name)}" style="font-size:1.1rem;font-weight:700;width:280px">
      <span class="spacer"></span>
      <button class="btn primary" id="sl-play">▶ Play setlist</button>
    </div>
    <div style="display:grid;grid-template-columns:1fr 300px;gap:16px">
      <div>
        <div class="section-h">Setlist order — drag to reorder</div>
        <div id="sl-songs"></div>
      </div>
      <div>
        <div class="section-h">Add songs from library</div>
        <div id="sl-available"></div>
      </div>
    </div>
    <div class="card" style="margin-top:16px;max-width:480px">
      <div class="section-h">Setlist settings</div>
      <div class="settings-grid">
        <label for="st-pause">Pause between songs</label>
        <span><input type="number" id="st-pause" value="${sl.settings.pauseSec}" min="0" max="120" style="width:70px"> seconds</span>
        <label for="st-countin">Count-in</label>
        <span><input type="number" id="st-countin" value="${sl.settings.countInBars}" min="0" max="4" style="width:70px"> bar${''}s${''} of metronome</span>
        <label for="st-metro">Metronome during song</label>
        <input type="checkbox" id="st-metro" ${sl.settings.metronomeDuringSong ? 'checked' : ''}>
        <label for="st-metro-sound">Metronome sound</label>
        <span><select id="st-metro-sound">${soundOpts}</select></span>
        <label for="st-metro-vol">Metronome volume</label>
        <span><input type="range" id="st-metro-vol" min="0" max="1" step="0.05" value="${metroVolume}"> <span id="st-metro-vol-val" style="color:var(--dim)">${Math.round(metroVolume * 100)}%</span></span>
        <label for="st-autostart">Start automatically once tuning is done</label>
        <input type="checkbox" id="st-autostart" ${sl.settings.autoStartAfterTuning ? 'checked' : ''}>
      </div>
    </div>
  `;
  drawSongs();

  document.getElementById('sl-back').addEventListener('click', async () => { await store.save(); drawList(); });
  document.getElementById('sl-play').addEventListener('click', async () => { await store.save(); navigate('player', sl.id); });
  document.getElementById('sl-name').addEventListener('change', async e => { sl.name = e.target.value.trim() || sl.name; await store.save(); });
  for (const [sel, key, cast] of [['#st-pause', 'pauseSec', Number], ['#st-countin', 'countInBars', Number]]) {
    document.querySelector(sel).addEventListener('change', e => { sl.settings[key] = Math.max(0, cast(e.target.value) || 0); store.save(); });
  }
  document.getElementById('st-metro').addEventListener('change', e => { sl.settings.metronomeDuringSong = e.target.checked; store.save(); });
  document.getElementById('st-autostart').addEventListener('change', e => { sl.settings.autoStartAfterTuning = e.target.checked; store.save(); });
  document.getElementById('st-metro-sound').addEventListener('change', e => { sl.settings.metronomeSound = e.target.value; store.save(); });
  const volIn = document.getElementById('st-metro-vol'), volVal = document.getElementById('st-metro-vol-val');
  volIn.addEventListener('input', () => { volVal.textContent = Math.round(volIn.value * 100) + '%'; }); // live label; save on release
  volIn.addEventListener('change', e => { sl.settings.metronomeVolume = Number(e.target.value); store.save(); });

  function drawSongs() {
    const listEl = document.getElementById('sl-songs');
    listEl.innerHTML = '';
    if (!inList.length) listEl.innerHTML = '<div class="empty-hint">Empty — add songs from the right.</div>';
    inList.forEach((s, i) => {
      const row = document.createElement('div');
      row.className = 'setlist-row';
      row.draggable = true;
      row.innerHTML = `
        <span class="drag-handle">⋮⋮</span>
        <span class="num">${i + 1}</span>
        <span class="name">${esc(s.title)} <span style="color:var(--dim)">· ${fmtTime(s.duration)}</span>
          ${i > 0 && !sameTuning(s.tuning, inList[i - 1].tuning) ? '<span class="badge warn" title="tuning changes here — Backline will open the tuner before this song">tuning change</span>' : ''}
        </span>
        <button class="btn small ghost up-btn" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button class="btn small ghost down-btn" ${i === inList.length - 1 ? 'disabled' : ''}>↓</button>
        <button class="btn small ghost danger rm-btn">✕</button>
      `;
      row.querySelector('.up-btn').addEventListener('click', () => move(i, -1));
      row.querySelector('.down-btn').addEventListener('click', () => move(i, 1));
      row.querySelector('.rm-btn').addEventListener('click', async () => { sl.songIds.splice(i, 1); await store.save(); drawEditor(sl); });
      row.addEventListener('dragstart', e => { e.dataTransfer.setData('text/plain', String(i)); row.classList.add('dragging'); });
      row.addEventListener('dragend', () => row.classList.remove('dragging'));
      row.addEventListener('dragover', e => e.preventDefault());
      row.addEventListener('drop', async e => {
        e.preventDefault();
        const from = +e.dataTransfer.getData('text/plain');
        const to = i;
        if (from === to) return;
        const [m] = sl.songIds.splice(from, 1);
        sl.songIds.splice(to, 0, m);
        await store.save();
        drawEditor(sl);
      });
      listEl.appendChild(row);
    });
  }

  function drawAvailable() {
    const av = document.getElementById('sl-available');
    av.innerHTML = '';
    if (!available.length) { av.innerHTML = '<div style="color:var(--dim)">All library songs are in this setlist.</div>'; return; }
    for (const s of available) {
      const row = document.createElement('div');
      row.className = 'setlist-row';
      row.style.cursor = 'pointer';
      row.innerHTML = `<span class="name">${esc(s.title)}</span>
        <span style="color:var(--dim)" class="tuning-badge">${(s.tuning || []).slice(-1)[0] || ''}</span>
        <button class="btn small primary">+</button>`;
      row.addEventListener('click', async () => { sl.songIds.push(s.id); await store.save(); drawEditor(sl); });
      av.appendChild(row);
    }
  }
  drawAvailable();

  async function move(i, d) {
    const j = i + d;
    if (j < 0 || j >= sl.songIds.length) return;
    [sl.songIds[i], sl.songIds[j]] = [sl.songIds[j], sl.songIds[i]];
    await store.save();
    drawEditor(sl);
  }
}

function esc(s) { return (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

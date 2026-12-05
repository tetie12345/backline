// Library view + add-song wizard.
import { API, api, store, toast, fmtTime, tuningName, sameTuning, relTime } from '../api.js';
import { openModal, closeModal, navigate } from '../app.js';
import { AT } from '../tabs/alphatab.js'; // tab editor preview only (render, no sound)
import { watchJobs, startDownload } from '../jobs.js';

export function renderLibrary(host) {
  host.innerHTML = `
    <div class="page-head">
      <h1>Library</h1>
      <span class="spacer"></span>
      <button class="btn primary" id="add-song-btn">+ Add song</button>
    </div>
    <div id="library-grid" class="grid"></div>
  `;
  drawSongs();
  document.getElementById('add-song-btn').addEventListener('click', openAddWizard);
  if (_jobsUnsub) _jobsUnsub();
  _jobsUnsub = watchJobs(onJobsUpdate);
}

let _jobsUnsub = null;
const _handledJobs = new Set();

function onJobsUpdate(jobs) {
  for (const j of jobs) {
    if (!j.songId) continue;
    if ((j.status === 'done' || j.status === 'error') && _handledJobs.has(j.id)) continue;
    const song = store.song(j.songId);
    if (!song) continue;
    if (j.status === 'running' || j.status === 'queued') {
      updateCardProgress(j);
    } else if (j.status === 'done') {
      _handledJobs.add(j.id);
      song.audioFile = j.audioFile;
      song.duration = j.duration;
      store.save();
      toast(`Audio ready: “${song.title}” 🎧`);
      drawSongs();
    } else if (j.status === 'error') {
      _handledJobs.add(j.id);
      toast(`Download failed for “${song.title}”: ${j.error || 'unknown error'}`, true);
      drawSongs();
    }
  }
  // live bar updates for still-running jobs
  for (const j of jobs.filter(x => x.status === 'running' || x.status === 'queued')) {
    updateCardProgress(j);
  }
}

function updateCardProgress(job) {
  const card = document.querySelector(`[data-song-id="${job.songId}"] .job-slot`);
  if (!card) return;
  const pct = job.status === 'done' ? 100 : (job.progress || 0);
  // real spotdl may not emit percentages (metadata/search phases): show an
  // indeterminate bar until real numbers flow
  const indet = job.status !== 'done' && pct < 8;
  card.innerHTML = `
    <div class="progress-row">
      <div class="progress-track"><div class="progress-fill ${indet ? 'indet' : ''}" style="width:${indet ? 34 : pct}%"></div></div>
      <span class="progress-pct">${indet ? '…' : pct + '%'}</span>
    </div>
    <div class="progress-label" title="${esc(job.message || '')}">${esc(job.message || 'Downloading…')}</div>
  `;
}

function drawSongs() {
  const grid = document.getElementById('library-grid');
  const songs = store.songs();
  if (!songs.length) {
    grid.innerHTML = `<div class="empty-hint" style="grid-column:1/-1">
      No songs yet.<br><br>Click <strong>+ Add song</strong> to search Songsterr for a tab,
      pick your guitar part, and pull in the audio.<br>You can also bring your own tab file.</div>`;
    return;
  }
  grid.innerHTML = '';
  for (const s of songs) {
    const card = document.createElement('div');
    card.className = 'card song-card';
    card.dataset.songId = s.id;
    card.innerHTML = `
      <div class="title">${esc(s.title)}</div>
      <div class="artist">${esc(s.artist || '')}</div>
      <div class="meta-row">
        <span>⏱ ${fmtTime(s.duration)}</span>
        <span class="tuning-badge" title="tuning">🎯 ${tuningName(s.tuning)}</span>
        ${s.tempoBpm ? `<span>♩ ${s.tempoBpm}</span>` : ''}
      </div>
      ${(s.playCount || s.secondsPracticed) ? `<div class="meta-row practice-stat" style="color:var(--dim);font-size:.8rem">
        ${s.playCount ? `<span title="times practiced">×${s.playCount}</span>` : ''}
        ${s.secondsPracticed ? `<span title="total practice time">⏳ ${fmtTime(s.secondsPracticed)}</span>` : ''}
        ${s.lastPracticedAt ? `<span title="last practiced">${relTime(s.lastPracticedAt)}</span>` : ''}
      </div>` : ''}
      <div class="flags">
        ${s.audioFile ? '<span class="badge ok">audio ✓</span>' : '<span class="badge missing">no audio</span>'}
        ${s.tabFile || s.tabOverrideTex ? '<span class="badge ok">tab ✓</span>' : '<span class="badge missing">no tab</span>'}
        ${s.notes?.length ? `<span class="badge warn">${s.notes.length} note${s.notes.length > 1 ? 's' : ''}</span>` : ''}
      </div>
      <div class="job-slot"></div>
    `;
    card.addEventListener('click', () => openEditSong(s.id));
    grid.appendChild(card);
  }
}

function esc(s) { return (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// =====================================================================
// Add-song wizard: 1) search  2) pick guitar part (with previews)  3) audio
// =====================================================================
function openAddWizard() {
  const wiz = { songId: null, tabFile: null, tracks: null, pickedTrack: null, revisionId: null };
  openModal(`
    <h3 class="modal-title">Add a song</h3>
    <div class="modal-steps">
      <span class="step-pill active" data-step="1">1 · Find tab</span>
      <span class="step-pill" data-step="2">2 · Guitar part</span>
      <span class="step-pill" data-step="3">3 · Audio</span>
    </div>
    <div id="wiz-body"></div>
  `);

  const body = () => document.getElementById('wiz-body');
  function pill(n) {
    document.querySelectorAll('.step-pill').forEach(p => p.classList.toggle('active', +p.dataset.step === n));
  }

  // ---- step 1: search ----
  function wizardSearch(prefill = '') {
    pill(1);
    body().innerHTML = `
      <div style="display:flex;gap:8px">
        <input type="search" id="wiz-q" placeholder='Search Songsterr, e.g. "Metallica One"' value="${esc(prefill)}" style="flex:1">
        <button class="btn primary" id="wiz-search-btn">Search</button>
      </div>
      <div class="search-results" id="wiz-results"></div>
      <div style="margin-top:14px;border-top:1px solid var(--line);padding-top:12px">
        <div class="section-h">Or bring your own</div>
        <div style="display:flex;gap:8px;align-items:center">
          <input type="file" id="wiz-upload" accept=".gp,.gp3,.gp4,.gp5,.gpx,.musicxml,.xml" style="flex:1;color:var(--dim)">
          <button class="btn" id="wiz-upload-btn">Use this tab file</button>
        </div>
      </div>
    `;
    const input = document.getElementById('wiz-q');
    const doSearch = async () => {
      const q = input.value.trim();
      if (!q) return;
      const res = document.getElementById('wiz-results');
      res.innerHTML = `
        <div style="color:var(--dim);padding:10px 0 4px">Searching Songsterr…</div>
        <div class="progress-row" style="margin-top:0"><div class="progress-track"><div class="progress-fill indet"></div></div></div>`;
      try {
        const hits = await API.songsterrSearch(q);
        res.innerHTML = '';
        if (!hits.length) { res.innerHTML = '<div style="color:var(--dim);padding:10px">No results. Try another search.</div>'; return; }
        for (const h of hits.slice(0, 25)) {
          const row = document.createElement('div');
          row.className = 'result-row';
          row.innerHTML = `<div><div class="r-title">${esc(h.title)}</div><div class="r-artist">${esc(h.artist)}</div></div>
                           <span class="spacer" style="flex:1"></span><span class="badge">use →</span>`;
          row.addEventListener('click', () => wizardTracks(h));
          res.appendChild(row);
        }
      } catch (e) { res.innerHTML = `<div style="color:var(--red);padding:10px">Search failed: ${esc(e.message)}</div>`; }
    };
    document.getElementById('wiz-search-btn').addEventListener('click', doSearch);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
    document.getElementById('wiz-upload-btn').addEventListener('click', async () => {
      const f = document.getElementById('wiz-upload').files[0];
      if (!f) return toast('Choose a file first', true);
      try {
        const { tabFile } = await API.uploadTab(f);
        const name = f.name.replace(/\.(gp5|gp4|gp3|gpx|gp|musicxml|xml)$/i, '');
        wizardTracks({ upload: true, tabFile, title: name });
      } catch (e) { toast(e.message, true); }
    });
    input.focus();
  }

  // ---- step 2: pick guitar part ----
  async function wizardTracks(hit) {
    pill(2);
    body().innerHTML = `
      <div style="color:var(--dim);padding:10px 0 4px">Loading track list…</div>
      <div class="progress-row" style="margin-top:0"><div class="progress-track"><div class="progress-fill indet"></div></div></div>`;
    try {
      if (hit.upload) {
        wiz.tabFile = hit.tabFile;
        const fakeTracks = [{ trackId: 0, name: 'Imported tab', instrument: 'guitar', tuning: null }];
        trackListUI(fakeTracks, hit.title);
        return;
      }
      const meta = await API.songsterrMeta(hit.songId);
      wiz.songId = hit.songId;
      wiz.meta = meta;
      wiz.tabFile = null;          // tab is fetched when a part is picked (step 3)
      wiz.revisionId = null;
      trackListUI(meta.tracks, meta.title);
    } catch (e) {
      body().innerHTML = `<div style="color:var(--red);padding:10px">Could not load tab: ${esc(e.message)}</div>
        <button class="btn" id="wiz-back">← Back</button>`;
      document.getElementById('wiz-back').addEventListener('click', () => wizardSearch());
    }
  }

  function trackListUI(tracks, title) {
    wiz.tracks = tracks;
    const guitar = tracks.filter(t => /guitar/i.test(t.instrument || '') || /guitar/i.test(t.name || ''));
    const others = tracks.filter(t => !guitar.includes(t));
    const ordered = [...guitar, ...others];
    body().innerHTML = `
      <div style="color:var(--dim);margin-bottom:8px">Tab loaded: <strong style="color:var(--text)">${esc(title)}</strong>.
      Pick the guitar part you want on screen while practicing — the list shows each part's name and tuning
      (use Songsterr itself to audition parts; Backline keeps the tab as a synced guide).</div>
      <div id="wiz-track-list"></div>
      <div style="display:flex;gap:8px;margin-top:14px;justify-content:space-between">
        <button class="btn ghost" id="wiz-back">← Back</button>
        <button class="btn primary" id="wiz-next" disabled>Next: audio →</button>
      </div>
    `;
    const list = document.getElementById('wiz-track-list');
    for (const t of ordered) {
      const row = document.createElement('div');
      row.className = 'track-row';
      row.innerHTML = `
        <span class="t-name">${esc(t.name)} <span class="badge">${esc(t.instrument || 'track')}</span></span>
        <span class="t-tuning">${t.tuning?.length ? tuningName(t.tuning) : ''}</span>
        <button class="btn small primary pick-btn" data-i="${t.trackId}">Pick</button>
      `;
      list.appendChild(row);
    }
    list.querySelectorAll('.pick-btn').forEach(b => b.addEventListener('click', () => {
      list.querySelectorAll('.track-row').forEach(r => r.classList.remove('selected'));
      b.closest('.track-row').classList.add('selected');
      wiz.pickedTrack = tracks.find(t => t.trackId === +b.dataset.i);
      document.getElementById('wiz-next').disabled = false;
    }));
    document.getElementById('wiz-back').addEventListener('click', () => wizardSearch());
    document.getElementById('wiz-next').addEventListener('click', async () => {
      const nextBtn = document.getElementById('wiz-next');
      if (!wiz.pickedTrack) return;
      nextBtn.disabled = true;
      nextBtn.textContent = 'Fetching tab…';
      body().insertAdjacentHTML('beforeend', `
        <div class="progress-row" id="wiz-tab-progress"><div class="progress-track"><div class="progress-fill indet"></div></div>
        <span class="progress-label">downloading & converting the tab</span></div>`);
      try {
        if (!wiz.tabFile && wiz.songId != null) {
          // fetch AFTER the pick so the alphaTex fallback converts exactly this part
          const res = await API.fetchTab(wiz.songId, wiz.pickedTrack.trackId);
          wiz.tabFile = res.tabFile;
          wiz.revisionId = res.revisionId;
        }
        wizardAudio();
      } catch (e) {
        toast('Could not fetch tab: ' + e.message, true);
        nextBtn.disabled = false;
        nextBtn.textContent = 'Next: audio →';
      }
    });
  }

  // ---- step 3: audio ----
  function wizardAudio() {
    pill(3);
    const t = wiz.pickedTrack;
    body().innerHTML = `
      <div style="color:var(--dim);margin-bottom:10px">Last step — Backline practices with the real recording, so it needs the song audio.
      A downloaded copy plays offline with zero stutter. <strong style="color:var(--amber)">Downloads run in the
      background</strong> — you can keep adding songs while it finishes.</div>
      <div class="section-h">Download from Spotify</div>
      <div style="display:flex;gap:8px">
        <input type="text" id="wiz-spotify" placeholder="Spotify link, or &quot;Artist - Song&quot;" style="flex:1"
               value="${wiz.meta ? esc(wiz.meta.artist + ' - ' + wiz.meta.title) : ''}">
        <button class="btn primary" id="wiz-dl-btn">Download in background</button>
      </div>
      <div style="color:var(--dim);font-size:.85rem;margin-top:6px">Pre-filled from the tab — edit if the recording differs (live version, alternate take…).</div>
      <div class="section-h" style="margin-top:16px">Or upload an audio file</div>
      <div style="display:flex;gap:8px;align-items:center">
        <input type="file" id="wiz-audio" accept="audio/*" style="flex:1;color:var(--dim)">
        <button class="btn" id="wiz-audio-btn">Upload</button>
      </div>
      <div id="wiz-upload-progress"></div>
      <div style="display:flex;gap:8px;margin-top:16px;justify-content:space-between">
        <button class="btn ghost" id="wiz-back">← Back</button>
        <button class="btn ghost" id="wiz-skip" title="song is saved but will be skipped until it has audio">Add without audio (add later) →</button>
      </div>
    `;
    document.getElementById('wiz-skip').addEventListener('click', () => saveSong(null));
    document.getElementById('wiz-back').addEventListener('click', () => wizardTracks(wiz.meta ? { songId: wiz.songId } : { upload: true, tabFile: wiz.tabFile, title: '…' }));
    document.getElementById('wiz-dl-btn').addEventListener('click', async () => {
      const q = document.getElementById('wiz-spotify').value.trim();
      if (!q) return;
      const btn = document.getElementById('wiz-dl-btn');
      btn.disabled = true; btn.textContent = 'Starting…';
      // save the song now, download runs in the background — progress bar
      // appears on the song card in the library
      const song = await saveSong(null);
      if (!song) { btn.disabled = false; btn.textContent = 'Download in background'; return; }
      try {
        await startDownload(q, song.id);
      } catch (e) {
        toast('Could not start download: ' + e.message, true);
      }
    });
    document.getElementById('wiz-audio-btn').addEventListener('click', async () => {
      const f = document.getElementById('wiz-audio').files[0];
      if (!f) return toast('Choose a file first', true);
      const btn = document.getElementById('wiz-audio-btn');
      btn.disabled = true; btn.textContent = 'Uploading…';
      const slot = document.getElementById('wiz-upload-progress');
      slot.innerHTML = `
        <div class="progress-row">
          <span class="progress-label">${esc(f.name)}</span>
          <div class="progress-track"><div class="progress-fill" id="up-fill" style="width:0%"></div></div>
          <span class="progress-pct" id="up-pct">0%</span>
        </div>`;
      try {
        const info = await API.uploadAudioProgress(f, pct => {
          const fill = document.getElementById('up-fill');
          const pctEl = document.getElementById('up-pct');
          if (fill) fill.style.width = pct + '%';
          if (pctEl) pctEl.textContent = pct + '%';
        });
        saveSong(info);
      } catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = 'Upload'; }
    });
  }

  async function saveSong(audioInfo) {
    const t = wiz.pickedTrack || { name: 'Imported tab', trackId: 0 };
    const song = {
      id: store.newId(),
      title: wiz.meta?.title || wiz.pickedTrack?.title || (wiz.tracks?.[0]?.name ?? 'Imported tab'),
      artist: wiz.meta?.artist || '',
      audioFile: audioInfo?.audioFile || null,
      duration: audioInfo?.duration ?? null,
      tabFile: wiz.tabFile,
      tabSource: wiz.songId ? { type: 'songsterr', songId: wiz.songId, trackId: t.trackId, revisionId: wiz.revisionId } : { type: 'upload' },
      tabOverrideTex: null,
      tuning: t.tuning || null,
      audioOffsetMs: 0,
      notes: [],
      tempoBpm: null,
    };
    store.state.songs.push(song);
    try { await store.save(); } catch (e) { toast('Save failed: ' + e.message, true); return null; }
    closeModal();
    toast(`“${song.title}” added to your library 🤘`);
    drawSongs();
    navigate('library');
    return song;
  }

  wizardSearch(); // render step 1 LAST: helpers above are initialized by now
}

// =====================================================================
// Edit song modal
// =====================================================================
function openEditSong(songId) {
  const s = store.song(songId);
  if (!s) return;
  openModal(`
    <h3 class="modal-title">Edit song</h3>
    <div style="display:flex;flex-direction:column;gap:10px">
      <div style="display:flex;gap:8px">
        <input type="text" id="ed-title" value="${esc(s.title)}" style="flex:2" title="title">
        <input type="text" id="ed-artist" value="${esc(s.artist)}" style="flex:1" title="artist">
      </div>
      <div class="settings-grid">
        <span class="section-h" style="margin:0">Audio</span>
        <span>${s.audioFile ? '✓ ' + esc(s.audioFile) : '<span style="color:var(--red)">none</span>'}
          <button class="btn small" id="ed-replace-audio" style="margin-left:8px">Replace / add</button></span>
        <span class="section-h" style="margin:0">Tab</span>
        <span>${s.tabFile ? '✓ ' + esc(s.tabFile) : 'none'}
          <button class="btn small" id="ed-edit-tab" style="margin-left:8px">Edit tab</button>
          <button class="btn small ghost" id="ed-replace-tab">Replace file</button></span>
        <span class="section-h" style="margin:0">Tuning</span>
        <span><span class="tuning-badge">${tuningName(s.tuning)}</span>
          <input type="text" id="ed-tuning" value="${(s.tuning || []).join(' ')}" placeholder="E2 A2 D3 G3 B3 E4" style="width:180px;margin-left:8px"></span>
        <span class="section-h" style="margin:0">Tempo</span>
        <span><input type="number" id="ed-bpm" value="${s.tempoBpm || ''}" placeholder="auto" style="width:90px"> BPM (used by the metronome; blank = read from tab)</span>
      </div>
      <div class="section-h">Notes (${s.notes.length})</div>
      <div class="notes-list" id="ed-notes"></div>
      <div style="display:flex;gap:8px;margin-top:10px;justify-content:space-between">
        <button class="btn danger" id="ed-delete">Delete song</button>
        <button class="btn primary" id="ed-save">Save</button>
      </div>
    </div>
  `);
  drawEditNotes();
  document.getElementById('ed-save').addEventListener('click', async () => {
    s.title = document.getElementById('ed-title').value.trim() || s.title;
    s.artist = document.getElementById('ed-artist').value.trim();
    s.tuning = document.getElementById('ed-tuning').value.trim().split(/\s+/).filter(Boolean);
    s.tempoBpm = +document.getElementById('ed-bpm').value || null;
    await store.save();
    closeModal(); drawSongs();
  });
  document.getElementById('ed-delete').addEventListener('click', async () => {
    if (!confirm(`Delete “${s.title}” from the library?`)) return;
    if (s.audioFile) try { await apiDelete(s.audioFile); } catch {}
    if (s.tabFile) try { await apiDelete(s.tabFile); } catch {}
    store.state.songs = store.state.songs.filter(x => x.id !== s.id);
    for (const sl of store.state.setlists) sl.songIds = sl.songIds.filter(id => id !== s.id);
    await store.save();
    closeModal(); drawSongs();
  });
  document.getElementById('ed-replace-audio').addEventListener('click', () => openAudioReplace(s));
  document.getElementById('ed-edit-tab').addEventListener('click', () => openTabEditor(s));
  document.getElementById('ed-replace-tab').addEventListener('click', async () => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.gp,.gp3,.gp4,.gp5,.gpx,.musicxml,.xml';
    inp.addEventListener('change', async () => {
      const f = inp.files[0]; if (!f) return;
      try {
        const { tabFile } = await API.uploadTab(f);
        if (s.tabFile) try { await apiDelete(s.tabFile); } catch {}
        s.tabFile = tabFile;
        s.tabOverrideTex = null;
        s.tabSource = { type: 'upload' };
        await store.save();
        closeModal(); drawSongs();
        toast('Tab replaced');
      } catch (e) { toast(e.message, true); }
    });
    inp.click();
  });

  function drawEditNotes() {
    const host = document.getElementById('ed-notes');
    if (!s.notes.length) { host.innerHTML = '<div style="color:var(--dim)">No notes yet — add them while listening in the Play view.</div>'; return; }
    host.innerHTML = '';
    for (const n of [...s.notes].sort((a, b) => a.t - b.t)) {
      const row = document.createElement('div');
      row.className = 'note-row';
      row.innerHTML = `<span class="note-time">${fmtTime(n.t)}</span><span class="note-text">${esc(n.text)}</span>`;
      host.appendChild(row);
    }
  }
}

async function openAudioReplace(s) {
  openModal(`
    <h3 class="modal-title">Audio for “${esc(s.title)}”</h3>
    <div style="display:flex;flex-direction:column;gap:12px">
      <div style="display:flex;gap:8px">
        <input type="text" id="ar-q" placeholder="Spotify link or &quot;Artist - Song&quot;" value="${esc(s.artist + ' - ' + s.title)}" style="flex:1">
        <button class="btn primary" id="ar-dl">Download in background</button>
      </div>
      <div style="color:var(--dim);font-size:.85rem">The download runs in the background — the song card shows live progress.</div>
      <div style="display:flex;gap:8px;align-items:center">
        <input type="file" id="ar-f" accept="audio/*" style="flex:1;color:var(--dim)">
        <button class="btn" id="ar-up">Upload</button>
      </div>
    </div>
  `);
  document.getElementById('ar-dl').addEventListener('click', async () => {
    const q = document.getElementById('ar-q').value.trim(); if (!q) return;
    const b = document.getElementById('ar-dl'); b.disabled = true; b.textContent = 'Starting…';
    try {
      await startDownload(q, s.id);
      closeModal();
      navigate('library');
      toast(`Downloading “${s.title}” in the background`);
    } catch (e) { toast(e.message, true); b.disabled = false; b.textContent = 'Download in background'; }
  });
  document.getElementById('ar-up').addEventListener('click', async () => {
    const f = document.getElementById('ar-f').files[0]; if (!f) return toast('Choose a file', true);
    try { s.audioFile = (await API.uploadAudio(f)).audioFile; await store.save(); closeModal(); drawSongs(); }
    catch (e) { toast(e.message, true); }
  });
}

async function apiDelete(path) { await api(`/api/media/${path}`, { method: 'DELETE' }); }

// alphaTex tab editor — write/tweak the tab as source, preview renders live.
function openTabEditor(s) {
  const initial = s.tabOverrideTex ||
    (s.tabFile ? null : '\\track "Guitar"\n\\staff {tabs}\n\\tuning (E4 B3 G3 D3 A2 E2)\n');
  openModal(`
    <h3 class="modal-title">Tab editor — “${esc(s.title)}”</h3>
    <div style="color:var(--dim);font-size:.85rem;margin-bottom:8px">
      AlphaTex source. ${s.tabFile && !s.tabOverrideTex ? 'This song currently uses a file tab; writing here <strong>replaces</strong> it with an editable alphaTex copy (the file stays in your library folder).' : ''}
      Syntax reference: <span style="color:var(--amber)">\\track, \\staff {tabs}, \\tuning (E4 B3 G3 D3 A2 E2), bars like 3.3.2 | 5.2.1</span></div>
    <textarea id="tex-edit" style="width:100%;height:300px;font-family:monospace;font-size:.9rem;white-space:pre">${esc(initial || '')}</textarea>
    <div style="display:flex;gap:8px;margin-top:10px;justify-content:space-between">
      <span>
        <button class="btn small" id="tex-preview">Preview below</button>
        ${s.tabOverrideTex ? '<button class="btn small ghost danger" id="tex-clear">Revert to file tab</button>' : ''}
      </span>
      <button class="btn primary" id="tex-save">Save tab</button>
    </div>
    <div id="tex-preview-box" style="margin-top:12px;max-height:260px;overflow:auto;background:#f5f2ea;border-radius:8px;color:#222">
      <div class="at-loading">Preview appears here.</div>
    </div>
  `);
  const ta = document.getElementById('tex-edit');
  let previewApi = null;
  document.getElementById('tex-preview').addEventListener('click', async () => {
    const box = document.getElementById('tex-preview-box');
    box.innerHTML = '<div class="at-loading">Rendering…</div>';
    try {
      if (previewApi) { try { previewApi.destroy?.(); } catch {} }
      box.innerHTML = '';
      const holder = document.createElement('div');
      box.appendChild(holder);
      previewApi = await AT.loadTex(ta.value, holder, { minimal: true });
    } catch (e) {
      box.innerHTML = `<div class="at-loading" style="color:var(--red)">${esc(e.message)}</div>`;
    }
  });
  const clearBtn = document.getElementById('tex-clear');
  if (clearBtn) clearBtn.addEventListener('click', async () => {
    s.tabOverrideTex = null;
    await store.save();
    closeModal(); drawSongs();
    toast('Reverted to the file tab');
  });
  document.getElementById('tex-save').addEventListener('click', async () => {
    const tex = ta.value.trim();
    if (!tex) return toast('Empty tab', true);
    s.tabOverrideTex = tex;
    await store.save();
    closeModal(); drawSongs();
    toast('Tab saved');
  });
}

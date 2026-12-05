// Thin fetch wrappers for the Backline server API.
export async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {},
    ...opts,
    body: opts.body instanceof FormData ? opts.body : (opts.body != null ? JSON.stringify(opts.body) : undefined),
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).error || msg; } catch {}
    throw new Error(`${msg} (${res.status})`);
  }
  const ct = res.headers.get('content-type') || '';
  return ct.includes('json') ? res.json() : res.text();
}

export const API = {
  getState: () => api('/api/state'),
  putState: (state) => api('/api/state', { method: 'PUT', body: state }),
  songsterrSearch: (q) => api(`/api/songsterr/search?q=${encodeURIComponent(q)}`),
  songsterrMeta: (id) => api(`/api/songsterr/meta/${id}`),
  fetchTab: (songId, trackId) => api('/api/tab/fetch', { method: 'POST', body: { songId, trackId } }),
  uploadTab: (file) => {
    const fd = new FormData(); fd.append('file', file);
    return api('/api/media/upload-tab', { method: 'POST', body: fd });
  },
  uploadAudio: (file) => {
    const fd = new FormData(); fd.append('file', file);
    return api('/api/media/upload-audio', { method: 'POST', body: fd });
  },
  spotdl: (query) => api('/api/audio/spotdl', { method: 'POST', body: { query } }),
  download: (query, songId) => api('/api/download', { method: 'POST', body: { query, songId } }),
  jobs: () => api('/api/jobs'),
  uploadAudioProgress: (file, onProgress) => new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/media/upload-audio');
    xhr.responseType = 'json';
    xhr.upload.addEventListener('progress', e => {
      if (e.lengthComputable && onProgress) onProgress(Math.round(e.loaded / e.total * 100));
    });
    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response);
      else reject(new Error((xhr.response && xhr.response.error) || `upload failed (${xhr.status})`));
    });
    xhr.addEventListener('error', () => reject(new Error('upload failed (network)')));
    const fd = new FormData(); fd.append('file', file);
    xhr.send(fd);
  }),
  mediaUrl: (p) => `/api/media/${p}`,
};

// ---------- state helpers ----------
export const store = {
  state: null,
  async load() { this.state = await API.getState(); return this.state; },
  // Keep local object identity on save: the server echoes the body back, and
  // replacing state with the echo would orphan every held reference (player's
  // S.curSong, open modals, etc.), silently dropping later mutations.
  async save() {
    const body = JSON.parse(JSON.stringify(this.state)); // serialize current truth
    await API.putState(body);
    return this.state;
  },
  songs() { return this.state.songs; },
  setlists() { return this.state.setlists; },
  song(id) { return this.state.songs.find(s => s.id === id); },
  setlist(id) { return this.state.setlists.find(s => s.id === id); },
  newId: () => 'id-' + Math.random().toString(36).slice(2, 10),
};

export function toast(msg, isError = false) {
  const host = document.getElementById('toast-host');
  const el = document.createElement('div');
  el.className = 'toast' + (isError ? ' error' : '');
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => el.remove(), isError ? 6000 : 3200);
}

export function fmtTime(sec) {
  if (sec == null || isNaN(sec)) return '--:--';
  sec = Math.round(sec);
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function tuningLabel(tuning) {
  if (!tuning || !tuning.length) return null;
  return tuning.join(' ');
}

export const TUNING_NAMES = {
  'E2 A2 D3 G3 B3 E4': 'Standard',
  'D2 A2 D3 G3 B3 E4': 'Drop D',
  'C2 G2 C3 F3 A3 D4': 'Drop C',
  'D2 G2 C3 F3 A3 D4': 'Drop C# / Db',
  'A2 D3 G3 C4 E4': 'Standard (5-string bass)',
  'E2 A2 D3 G3 B3 E4 ': 'Standard',
};

export function tuningName(tuning) {
  if (!tuning || !tuning.length) return 'Unknown';
  const key = tuning.join(' ').trim().toUpperCase().replace(/\s+/g, ' ');
  const norm = {};
  for (const [k, v] of Object.entries(TUNING_NAMES)) norm[k.toUpperCase().trim()] = v;
  return norm[key] || tuning.join(' ');
}

export function sameTuning(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const norm = t => (t || []).map(x => x.replace(/\s/g, '').toUpperCase());
  const na = norm(a), nb = norm(b);
  if (na.length !== nb.length) return false;
  return na.every((x, i) => x === nb[i]);
}

/** "2d ago" style relative time for practice stats */
export function relTime(ts) {
  if (!ts) return '';
  const s = (Date.now() - ts) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}

// App shell: router between Library / Setlists / Play.
import { store, toast, API } from './api.js';
import { renderLibrary } from './views/library.js';
import { renderSetlists } from './views/setlists.js';
import { renderPlayer } from './views/player.js';
import { openTuner } from './views/tuner-overlay.js';

const views = { library: renderLibrary, setlists: renderSetlists, player: renderPlayer };
let current = null;

export function navigate(view, ...args) {
  if (!views[view]) return;
  current = view;
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  const host = document.getElementById('view');
  host.innerHTML = '';
  views[view](host, ...args);
}

// ---------- modal helpers ----------
export function openModal(html) {
  const host = document.getElementById('modal-host');
  document.getElementById('modal-card').innerHTML = html;
  host.classList.remove('hidden');
}
export function closeModal() {
  document.getElementById('modal-host').classList.add('hidden');
  document.getElementById('modal-card').innerHTML = '';
}
document.getElementById('modal-backdrop').addEventListener('click', () => closeModal());

function checkServer() {
  const dot = document.getElementById('server-status');
  API.getState().then(() => { dot.classList.remove('bad'); dot.title = 'server connected'; })
    .catch(() => { dot.classList.add('bad'); dot.title = 'server unreachable'; });
}

async function init() {
  document.querySelectorAll('.nav-btn').forEach(b =>
    b.addEventListener('click', () => navigate(b.dataset.view)));
  document.getElementById('tuner-btn').addEventListener('click', () => {
    // pre-select the current/queued song's tuning if there is one
    const cur = window._backlinePlayer && window._backlinePlayer.curSong;
    openTuner((cur && cur.tuning) || null);
  });
  try {
    await store.load();
  } catch (e) {
    toast('Could not reach the Backline server. Is ./run.sh running?', true);
    console.error(e);
  }
  checkServer();
  setInterval(checkServer, 30000);
  navigate('library');
}

window._backline = { navigate, openModal, closeModal, store, toast };
init();

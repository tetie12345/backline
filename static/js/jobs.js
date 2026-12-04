// Background download-job watcher: polls /api/jobs while anything is active and
// notifies subscribers. Jobs carry songId so the library can attach progress to
// song cards. Polling stops when nothing has been active for a while.
import { API } from './api.js';

const subs = new Set();
let timer = null;
let last = [];
let lastActiveAt = 0;

function anyActive(jobs) {
  return jobs.some(j => j.status === 'running' || j.status === 'queued');
}

async function poll() {
  try {
    last = await API.jobs();
    if (anyActive(last)) lastActiveAt = Date.now();
    for (const cb of [...subs]) {
      try { cb(last); } catch (e) { console.error('jobs subscriber failed', e); }
    }
    // idle for >8s with nothing running → stop polling (restart on next download)
    if (Date.now() - lastActiveAt > 8000 && !anyActive(last)) stop();
  } catch { /* server hiccup — keep the timer, next tick retries */ }
}

function start() {
  lastActiveAt = Date.now();
  if (timer) return;
  poll();
  timer = setInterval(poll, 1200);
}
function stop() { if (timer) { clearInterval(timer); timer = null; } }

/** Subscribe to job-list updates: cb(jobs). Returns an unsubscribe fn. */
export function watchJobs(cb) {
  subs.add(cb);
  start();
  if (last.length) cb(last);
  return () => subs.delete(cb);
}

/** Fire a background download and make sure polling is live. */
export function startDownload(query, songId) {
  lastActiveAt = Date.now();
  start();
  return API.download(query, songId);
}

/** Current snapshot (may be empty before the first poll). */
export function jobsSnapshot() { return last; }

/** The job belonging to a song, if any. */
export function jobForSong(songId) {
  return last.find(j => j.songId === songId) || null;
}

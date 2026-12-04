# BACKLINE — guitar setlist practice app

Local-first web app for guitarists: build a setlist of songs, download their audio
(Spotify link → spotdl), get synced guitar tabs (Songsterr / own .gp files / alphaTex
editor), then run the setlist back-to-back with tuning breaks, count-ins, metronome,
looping, and a notes mode.

## Architecture (fixed — do not change file names or interfaces without parent approval)

- `server.py` — FastAPI backend, serves `static/` and all `/api/*` routes.
- `static/index.html` + `static/js/app.js` — SPA shell + router, owner: parent agent.
- `static/js/views/library.js`, `setlists.js`, `player.js` — owner: parent agent.
- `static/js/tabs/alphatab.js` — alphaTab integration module (see contract below).
  Usage in the app: external-media mode (audio drives the synced cursor) for the
  player; minimal render-only mode for the tab editor preview. NO synth playback
  anywhere — the app always plays the full recording; tabs are guidance only.
- `static/js/audio/metronome.js`, `static/js/audio/tuner.js` — audio modules (see below).
- `static/css/style.css` — single stylesheet, dark theme, owner: parent agent.
- `electron/main.js` — desktop shell: spawns `run.sh` (or reuses a healthy
  server on :8642), waits for `/api/health`, opens a native window on native
  Wayland when available, grants mic permission (tuner) and allows autoplay.
  Owns `electron/` (owner: parent agent).
- `data/` — runtime data (audio/, tabs/, state.json). NOT committed.

## Server API contract (backend agent)

All JSON unless noted. Errors: `{"error": "..."}` with 4xx/5xx.

- `GET  /api/state` → full state.json `{songs:[...], setlists:[...]}`
- `PUT  /api/state` → replace whole state.json (body = same shape), returns state.
- `GET  /api/songsterr/search?q=` → `[{songId, title, artist, thumb}]` (GET and POST both accepted; `q` is the search field)
- `GET  /api/songsterr/meta/{songId}` → `{songId, title, artist, tracks:[{trackId, name, instrument, tuning:[...]}]}` (tuning = note names like "E4","B3","G3","D3","A2","E2", may be missing)
- `POST /api/tab/fetch` body `{songId, trackId?}` → downloads tab source for the song,
  saves to `data/tabs/`, returns `{tabFile, revisionId, kind?}`.
  Primary path: original Guitar Pro source via Songsterr `/api/revision/{revId}` (`source`
  field) → `tabs/s{songId}.gp5`. Fallback (many revisions have no GP source): fetch
  Songsterr's per-track notation JSON from CDN `dqsljvtekg760.cloudfront.net/{songId}/
  {revisionId}/{image}/{trackId}.json` and convert to alphaTex → `tabs/s{songId}.atx`,
  response carries `kind:"alphaTex"` (`tabType`), plus `trackId`. The fallback converts
  EXACTLY the requested track (single-track; alphaTab 1.9 rejects Songsterr's
  percussion articulation names, and the app shows one picked part anyway). Grammar
  rules for the converter are documented in the backline-backend skill
  (references/alphatex-grammar.md). `trackId` = track list index.
- `POST /api/songsterr/video-points/{songId}/{revId}` → passthrough of Songsterr timing list
- `POST /api/media/songsterr-tab/{songId}` → downloads tab file if not present, returns same
  shape as tab/fetch (idempotent cache)
- `POST /api/media/upload-tab` multipart (field `file`) → saves to `data/uploads/`,
  returns `{tabFile:"uploads/<name>"}`
- `POST /api/media/upload-audio` multipart (`file`) → returns `{audioFile:"audio/<name>", duration:<sec>}`
- `POST /api/audio/spotdl` body `{query}` (Spotify URL or "Artist - Title") → LEGACY sync spotdl
  download into `data/audio/`, returns `{audioFile, duration, title}` (kept for compat/tests)
- `POST /api/download` body `{query, songId?}` → starts a BACKGROUND spotdl job
  (max 2 concurrent via semaphore, others queued), returns `{jobId, job}` immediately
- `GET  /api/jobs` → `[{id, query, songId, status: queued|running|done|error, progress 0-100,
  message, audioFile, duration, title, error, createdAt}]` newest first — progress parsed
  from spotdl's own output; `songId` is client metadata echoed back so the frontend can
  attach the bar to a song card
- `GET  /api/jobs/{id}` → single job
- `GET  /api/media/{path}` → serves `data/<path>` (audio + tabs; range request support for audio!)
- `DELETE /api/media/{path}` → deletes file
- State.song shape: `{id, title, artist, duration?, audioFile?, tabFile?, tabSource:{type:"songsterr"|"upload", songId?, trackId?}, tabOverrideTex?, tuning:[...], audioOffsetMs:0, notes:[{id, t:<sec>, text, color?}], tempoBpm?}`
- State.setlist shape: `{id, name, songIds:[...], settings:{pauseSec:5, countInBars:1, metronome:true, metronomeDuringSong:false, autoStartAfterTuning:true}}`

Run: `./run.sh` (creates `venv/`, installs `requirements.txt`, starts uvicorn on port 8642).
`requirements.txt`: fastapi, uvicorn, spotdl, python-multipart, requests.
spotdl needs ffmpeg on PATH — present on this machine; if `venv` creation fails on
python 3.14, try `pip install --pre` or pin, and document in README.

## alphaTab module contract (tabs agent) — static/js/tabs/alphatab.js

ES module, CDN alphaTab (jsdelivr, pinned version, includes soundfont path constant).
```js
export const AT = {
  load(fileUrl, container, {soundFontUrl}?) -> api,
  // api:
  //   tracks() -> [{index, name, instrument, isGuitar, strings, tuning:[...], volume}]
  //   showOnlyTrack(i), showTrack(i, bool), trackInfo -> [{...}]
  //   on('position', fn(ms, tick)) / on('finished', fn) / on('loaded', fn)
  //   durationMs(), tickPosition(), setTickPosition(tick)  (driving cursor from external audio)
  //   play(), pause(), stop()            (synth playback — used when no audio file)
  //   setTempo(scale)                    (synth speed)
  //   renderMode: horizontal scroll auto-scroll
}
```
Must verify real behavior in a headless browser against a real Guitar Pro file (the
Songsterr fetch path or alphaTab's demo `https://www.alphatab.net/files/canon.gp`).
Key open question to resolve from alphatab.net docs: exact API for cursor-driven
external audio (manual tickPosition while playing an <audio> element) and metronome
events. Provide `demo.html` under `static/` proving it works, tested via browser_exec.

## Audio modules contract (audio agent)

`static/js/audio/metronome.js`:
```js
export class Metronome {
  constructor(bpm) ; start({bars=1, label=true}) -> countIn promise
  // tick callback per beat: cb(beatIndex, totalBeats, isDownbeat)
  // playBar(bpm, bars) - fire clicks (accent on beat 1), can run during song
  stop()
}
```
Pure Web Audio (OscillatorNode clicks), no external assets.

`static/js/audio/tuner.js`:
```js
export class Tuner {
  constructor() ; start() ; stop() ;
  on('pitch', fn(freq, note, cents, conf)) ;
  on('level', fn(rms)) ;              // "is someone playing" indicator
}
```
Autocorrelation pitch detection on getUserMedia mic input. Note names A4=440,
noteName(freq)->["E2".."E4"] style helper exported: `export function nearestNote(freq)`.
Demo page `static/tuner-demo.html` (mic may be unavailable headless — degrade gracefully).
Headless test: feed a synthetic oscillator through the same detection function
(export the pure detection fn too: `export function detectPitch(buffer, sampleRate)`).

## Views (parent agent)

Three tabs: Library / Setlists / Play. First-time user clarity: big "+" add song
wizard (search Songsterr → track picker with per-track preview buttons → audio
via Spotify link or upload), setlist builder (add songs, drag to reorder),
Play view runs the full ceremony: tune-check → pause → count-in → play, loop,
A/B loop, notes mode.

## Definition of done

- `./run.sh` starts server; pages load at localhost:8642 with no console errors.
- End-to-end smoke: add song (Songsterr search → tab cached → audio), build setlist,
  play with count-in and synced tab cursor, tuner appears on tuning change, loop works.
- All committed and pushed to github.

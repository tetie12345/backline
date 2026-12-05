# Backline — guitar setlist practice app

Desktop app (Electron shell) + local server: build a setlist of songs, download
their audio (Spotify link → spotdl), get synced guitar tabs (Songsterr / own .gp
files / alphaTex editor), then run the setlist back-to-back with tuning breaks,
count-ins, metronome, looping, and a notes mode.

## Running it

```bash
./backline.sh        # desktop app: native window, spawns the server itself
```

First run installs the Electron runtime and creates the Python venv. The app
menu can also be used: Backline is registered under `~/.local/share/applications/backline.desktop`.

Web-only alternative (no window): `./run.sh` → http://localhost:8642.

## Highlights

- **Library** — search Songsterr for tabs, pick the exact guitar part you want
  on screen (each part listed with name and tuning), then pull in the audio:
  download via a Spotify link (spotdl) or upload your own file. Downloaded
  copies play offline, instantly, with zero stutter. Backline always plays the
  full recording — the tab is a synced visual guide, never a synth replacement
  (learn the part on Songsterr, rehearse the show here).
- **Setlists** — order songs with drag & drop. Backline flags tuning changes
  between songs automatically. Per-setlist settings: pause length, count-in bars,
  metronome during the song, auto-start after tuning.
- **Practice player** — the show runner:
  - *Waiting for the next song…* pause screen with the upcoming song and its tuning
  - If the tuning changed: a live **tuner** that listens through your mic and
    marks each string green as it matches — the song starts when you're ready
    (auto or manual)
  - Metronome **count-in** (configurable bars, at the song's tempo)
  - **Synced tab**: the tab cursor follows the audio; nudge it live with `←`/`→`
    (±50ms, shift = ±5ms) — the offset is remembered per song
  - **Loop**: loop the whole song, or set an **A/B section loop**
  - **Notes mode**: press `N` at any moment to pin a note to that timestamp;
    click any note to jump straight back
  - Songs without audio are flagged in the Library and skipped during a run —
    add the audio and they slot right back in.
- **Tuner any time** — the 🎯 button in the top bar opens the tuner whenever you
  want (target-tuning selector: Standard, Drop D, D Standard, half-step down,
  Drop C, Open G, or the current song's tuning) — no tuning change needed.
- **Tab editor** — every song's tab can be replaced by your own `.gp`/MusicXML
  file or edited as alphaTex source with a live preview.

Keyboard: `space` play/pause · `L` loop song · `A`/`B` loop section · `N` note ·
`←`/`→` nudge sync · `S` next song.

## Web-only mode

```bash
./run.sh             # server only → http://localhost:8642
```

First run creates a Python venv and installs dependencies (fastapi, uvicorn,
spotdl). `ffmpeg` must be on your PATH for audio downloads (any recent Linux
distro has it).

## How it works

```
server.py            FastAPI backend: Songsterr proxy + spotdl + library state + media files
static/              the SPA (plain HTML/JS, alphaTab vendored locally — no build step)
electron/            desktop shell: spawns the server, native window, mic permissions
data/                your music: audio/, tabs/, state.json  (gitignored — it's yours)
```

- Tabs come from Songsterr's own player endpoints (search, per-track metadata,
  original Guitar Pro source). You can also use entirely your own files.
- Audio comes from whatever you point it at: a Spotify link (spotdl finds the
  matching recording) or any audio file you upload. Only play recordings you have
  the rights to.

## Backend notes (server.py)

Environment overrides: `HOST` / `PORT` (default `127.0.0.1:8642`),
`SONGSTERR_BASE` (API base, point at a mock for testing), `SONGSTERR_UA`,
`SONGSTERR_TIMEOUT`, `SPOTDL_BIN`, `SPOTDL_TIMEOUT`.

Endpoint reference (full contract in SPEC.md):

| Method | Path | Notes |
|---|---|---|
| GET/PUT | `/api/state` | whole `state.json`; PUT validates `songs`/`setlists` are lists |
| POST | `/api/songsterr/search?q=` | `[{songId, title, artist, thumb}]` |
| GET | `/api/songsterr/meta/{songId}` | + `revisionId` (tab/fetch needs it) |
| POST | `/api/tab/fetch` | `{songId, trackId?}` → `{tabFile:"tabs/s{id}.gp5", revisionId}` |
| POST | `/api/songsterr/video-points/{songId}/{revId}` | passthrough of Songsterr's timing list |
| POST | `/api/media/songsterr-tab/{songId}` | idempotent cache, same shape as `tab/fetch` |
| POST | `/api/media/upload-tab` | multipart `file` → `{tabFile:"uploads/<name>"}` |
| POST | `/api/media/upload-audio` | multipart `file` → `{audioFile:"audio/<name>", duration}` |
| POST | `/api/audio/spotdl` | `{query}` → `{audioFile, duration, title}` |
| GET/DELETE | `/api/media/{path}` | serves/deletes `data/<path>`; GET honors **Range** (audio seeking) |

Behavior details:

- `tab/fetch` and `media/songsterr-tab/{id}` are cache-first: once
  `data/tabs/s{songId}.gp5` exists they return it without contacting
  Songsterr. The revision id lives in a `tabs/s{songId}.rev.json` sidecar.
- Uploads never silently overwrite — collisions get `-1`, `-2`, … suffixes.
- Songsterr upstream calls (unofficial, normalized defensively): search
  `GET /api/songs?pattern=` with legacy `GET /a/ra/songs.json?pattern=`
  fallback; meta `GET /api/meta/{id}` (revision fallback
  `GET /api/meta/{id}/revisions`); source `GET /api/revision/{revId}` →
  `source`; timings `GET /api/video-points/{s}/{r}/list`. Tuning MIDI arrays
  become note names (`[64,59,…]` → `["E4","B3",…]`); `instrumentId` maps to
  General MIDI names. Non-commercial use only; the server sends an
  identifying User-Agent and caches aggressively. On networks where
  Songsterr's access policy declines automated clients, these endpoints
  return `502 {"error": …}`.
- Audio durations come from `ffprobe`; if it's missing, `duration` is `null`.
- Errors are always `{"error": "…"}` — FastAPI's default `{"detail": …}` shape
  is translated by exception handlers, including 422 validation errors.

Dependency pins (see `requirements.txt`): spotdl 4.6.0 forces `fastapi>=0.162`,
and every fastapi release in that range ships a native-telemetry middleware
that crashes **every request** with `opentelemetry-api` 1.46 (`TypeError:
get_logger() takes 1 positional argument…` — fastapi passes positional args
that 1.46 made keyword-only). The pin set is therefore
`fastapi==0.165.1` + `opentelemetry-api<1.46` + `uvicorn>=0.23.2,<0.24`
(spotdl's range). If fastapi releases a fixed telemetry path, the
`opentelemetry-api` pin can be dropped. Verified on Python 3.14 (Arch); wheels
exist for all deps. If a future dependency has no 3.14 wheel, try
`venv/bin/pip install --pre -r requirements.txt`. If YouTube extraction breaks
later, refresh yt-dlp (`venv/bin/pip install -U yt-dlp`).

## Status

Work in progress — guitar tracks only for now (bass/drums show as preview
options when a song has them, but the app is built around 6-string guitar
practice).

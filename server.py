"""Backline backend — FastAPI app serving static/ and all /api/* routes.

Implements the "Server API contract" from SPEC.md:

  GET    /api/state                              -> full state.json
  PUT    /api/state                              -> replace whole state.json
  POST   /api/songsterr/search?q=                -> [{songId, title, artist, thumb}]
  GET    /api/songsterr/meta/{songId}            -> {songId, title, artist, tracks, revisionId}
  POST   /api/tab/fetch                          {songId, trackId?} -> cached .gp5 download
  POST   /api/songsterr/video-points/{songId}/{revId}  -> Songsterr timing list passthrough
  GET    /api/songsterr/chords/{songId}          -> {songId, title, artist, chordpro, ...}
                                                    (ChordPro text; cached data/tabs/c{songId}.json;
                                                     404 when Songsterr has no chords sheet)
  POST   /api/media/songsterr-tab/{songId}       -> idempotent tab cache fetch
  POST   /api/media/upload-tab                   multipart field "file" -> data/uploads/
  POST   /api/media/upload-audio                 multipart field "file" -> data/audio/
  POST   /api/audio/spotdl                       {query} -> data/audio/ via spotdl (sync)
  POST   /api/download                           {query, songId?} -> {jobId} background download
  GET    /api/jobs                               -> all download jobs (id/status/progress/result)
  GET    /api/jobs/{id}                          -> one download job
  GET    /api/media/{path}                       -> serves data/<path> (Range supported)
  DELETE /api/media/{path}                       -> deletes data/<path>

All JSON responses; errors are {"error": "..."} with 4xx/5xx status codes.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Optional

import requests
from fastapi import Body, FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

import songsterr_tex

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DATA_DIR = Path(os.environ.get("BACKLINE_DATA_DIR") or BASE_DIR / "data")
AUDIO_DIR = DATA_DIR / "audio"
TABS_DIR = DATA_DIR / "tabs"
UPLOADS_DIR = DATA_DIR / "uploads"
STATE_FILE = DATA_DIR / "state.json"

for _d in (DATA_DIR, AUDIO_DIR, TABS_DIR, UPLOADS_DIR):
    _d.mkdir(parents=True, exist_ok=True)

# Overridable so the Songsterr client logic can be tested against a local mock.
SONGSTERR_BASE = os.environ.get("SONGSTERR_BASE", "https://www.songsterr.com").rstrip("/")
# Host serving Songsterr's own per-track notation JSON (one document per track:
# {cdn}/{songId}/{revisionId}/{image}/{trackIndex}.json). Separate from
# SONGSTERR_BASE so mocks can point the two hosts wherever they like.
SONGSTERR_CDN = os.environ.get(
    "SONGSTERR_CDN", "https://dqsljvtekg760.cloudfront.net"
).rstrip("/")
# Host serving Songsterr's ChordPro chord sheets ({hash}.chordpro documents).
# Separate from SONGSTERR_BASE so mocks can point each host wherever they like.
SONGSTERR_CHORDPRO_CDN = os.environ.get(
    "SONGSTERR_CHORDPRO_CDN", "https://chordpro1.songsterr.com"
).rstrip("/")
SONGSTERR_UA = os.environ.get(
    "SONGSTERR_UA",
    "Backline/0.1 (personal local practice app; non-commercial; not a scraper)",
)
SONGSTERR_TIMEOUT = float(os.environ.get("SONGSTERR_TIMEOUT", "20"))
SPOTDL_TIMEOUT = int(os.environ.get("SPOTDL_TIMEOUT", "600"))

_EMPTY_STATE: dict[str, Any] = {"songs": [], "setlists": []}

_state_lock = threading.Lock()
_download_lock = threading.Lock()

_session = requests.Session()
_session.headers.update({"User-Agent": SONGSTERR_UA, "Accept": "application/json"})

# General MIDI program names (0-indexed). Songsterr's instrumentId is the GM
# program number (e.g. 30 = Distortion Guitar); 1024 = percussion/drums.
GM_PROGRAMS = (
    "Acoustic Grand Piano", "Bright Acoustic Piano", "Electric Grand Piano",
    "Honky-tonk Piano", "Electric Piano 1", "Electric Piano 2", "Harpsichord",
    "Clavi", "Celesta", "Glockenspiel", "Music Box", "Vibraphone", "Marimba",
    "Xylophone", "Tubular Bells", "Dulcimer", "Drawbar Organ", "Percussive Organ",
    "Rock Organ", "Church Organ", "Reed Organ", "Accordion", "Harmonica",
    "Tango Accordion", "Acoustic Guitar (nylon)", "Acoustic Guitar (steel)",
    "Electric Guitar (jazz)", "Electric Guitar (clean)", "Electric Guitar (muted)",
    "Overdriven Guitar", "Distortion Guitar", "Guitar Harmonics", "Acoustic Bass",
    "Electric Bass (finger)", "Electric Bass (pick)", "Fretless Bass", "Slap Bass 1",
    "Slap Bass 2", "Synth Bass 1", "Synth Bass 2", "Violin", "Viola", "Cello",
    "Contrabass", "Tremolo Strings", "Pizzicato Strings", "Orchestral Harp",
    "Timpani", "String Ensemble 1", "String Ensemble 2", "Synth Strings 1",
    "Synth Strings 2", "Choir Aahs", "Voice Oohs", "Synth Choir", "Orchestra Hit",
    "Trumpet", "Trombone", "Tuba", "Muted Trumpet", "French Horn", "Brass Section",
    "Synth Brass 1", "Synth Brass 2", "Soprano Sax", "Alto Sax", "Tenor Sax",
    "Baritone Sax", "Oboe", "English Horn", "Bassoon", "Clarinet", "Piccolo",
    "Flute", "Recorder", "Pan Flute", "Blown Bottle", "Skakuhachi", "Whistle",
    "Ocarina", "Lead 1 (square)", "Lead 2 (sawtooth)", "Lead 3 (calliope)",
    "Lead 4 (chiff)", "Pad 1 (new age)", "Pad 2 (warm)", "Pad 3 (polysynth)",
    "Pad 4 (choir)", "Pad 5 (bowed)", "Pad 6 (metallic)", "Pad 7 (halo)",
    "Pad 8 (sweep)", "FX 1 (rain)", "FX 2 (soundtrack)", "FX 3 (crystal)",
    "FX 4 (atmosphere)", "FX 5 (brightness)", "FX 6 (goblins)", "FX 7 (echoes)",
    "FX 8 (sci-fi)", "Sitar", "Banjo", "Shamisen", "Koto", "Kalimba", "Bag pipe",
    "Fiddle", "Shanai", "Tinkle Bell", "Agogo", "Steel Drums", "Woodblock",
    "Taiko Drum", "Melodic Tom", "Synth Drum", "Reverse Cymbal",
    "Guitar Fret Noise", "Breath Noise", "Seashore", "Bird Tweet", "Telephone Ring",
    "Helicopter", "Applause", "Gunshot",
)

_NOTE_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")


def midi_to_note(midi: int) -> str:
    """MIDI note number -> note name, e.g. 64 -> 'E4', 40 -> 'E2'."""
    midi = int(midi)
    return f"{_NOTE_NAMES[midi % 12]}{midi // 12 - 1}"


def _normalize_tuning(raw: Any) -> Optional[list]:
    """Songsterr tuning -> list of note names like ["E4","B3","G3","D3","A2","E2"].

    Accepts MIDI-number arrays (the common case) and passes through string
    arrays. Returns None when absent/unusable ("may be missing" per contract).
    """
    if not isinstance(raw, (list, tuple)) or not raw:
        return None
    out: list = []
    for v in raw:
        try:
            out.append(midi_to_note(int(v)))
        except (TypeError, ValueError):
            if isinstance(v, str) and v.strip():
                out.append(v.strip())
            else:
                return None
    return out or None


def _instrument_name(track: dict) -> str:
    name = track.get("instrument")
    if isinstance(name, str) and name.strip():
        return name.strip()
    iid = track.get("instrumentId")
    if not isinstance(iid, (int, float)) or isinstance(iid, bool):
        return "Unknown"
    iid = int(iid)
    if iid == 1024:
        return "Drums"
    if 0 <= iid < len(GM_PROGRAMS):
        return GM_PROGRAMS[iid]
    return f"Instrument {iid}"


def _first(d: dict, *keys: str, default: Any = None) -> Any:
    for k in keys:
        if d.get(k) is not None:
            return d[k]
    return default


def _norm_search_hit(hit: dict) -> dict:
    song_id = _first(hit, "id", "songId")
    artist = hit.get("artist")
    artist_name = artist.get("name") if isinstance(artist, dict) else artist
    return {
        "songId": song_id,
        "title": hit.get("title") or hit.get("songTitle") or "",
        "artist": artist_name or "",
        "thumb": _first(hit, "thumb", "thumbUrl", "image", "artistImage"),
    }


def _norm_track(t: dict) -> dict:
    track: dict[str, Any] = {
        "trackId": _first(t, "id", "partId", "trackId"),
        "name": _first(t, "name", "title", default="") or "",
        "instrument": _instrument_name(t),
    }
    tuning = _normalize_tuning(t.get("tuning"))
    if tuning is not None:
        track["tuning"] = tuning
    return track


def _extract_revision_id(meta: dict) -> Optional[int]:
    rev = _first(meta, "revisionId", "latestRevisionId", "currentRevisionId")
    if isinstance(rev, dict):
        rev = _first(rev, "id", "revisionId")
    if rev is None:
        rev = meta.get("revision")
        if isinstance(rev, dict):
            rev = _first(rev, "id", "revisionId")
    if rev is None:
        revs = meta.get("revisions")
        if isinstance(revs, list) and revs and isinstance(revs[0], dict):
            rev = _first(revs[0], "id", "revisionId")
    try:
        return int(rev) if rev is not None else None
    except (TypeError, ValueError):
        return None


def _songsterr_get(path: str, **kwargs) -> requests.Response:
    return _session.get(f"{SONGSTERR_BASE}{path}", timeout=SONGSTERR_TIMEOUT, **kwargs)


def _songsterr_err(resp: requests.Response, what: str) -> HTTPException:
    """Map an upstream Songsterr failure to a contract-shaped 502."""
    detail = ""
    try:
        j = resp.json()
        detail = j.get("error") or j.get("message") or ""
    except ValueError:
        detail = (resp.text or "")[:200]
    msg = f"Songsterr {what} failed (HTTP {resp.status_code})"
    if detail:
        msg += f": {detail}"
    return HTTPException(status_code=502, detail=msg)


def _fetch_search(query: str) -> list:
    """Search Songsterr: modern /api/songs first, legacy /a/ra/songs.json fallback."""
    try:
        r = _songsterr_get("/api/songs", params={"pattern": query, "size": 20})
        r.raise_for_status()
        hits = r.json()
    except (requests.RequestException, ValueError):
        r = _songsterr_get("/a/ra/songs.json", params={"pattern": query})
        if r.status_code != 200:
            raise _songsterr_err(r, "search")
        try:
            hits = r.json()
        except ValueError:
            raise HTTPException(status_code=502, detail="Songsterr search returned invalid JSON")
    if not isinstance(hits, list):
        raise HTTPException(status_code=502, detail="Songsterr search returned unexpected shape")
    return [_norm_search_hit(h) for h in hits if isinstance(h, dict)]


def _fetch_meta(song_id: int) -> dict:
    """Songsterr meta -> contract shape {songId, title, artist, tracks, revisionId}."""
    r = _songsterr_get(f"/api/meta/{song_id}")
    if r.status_code != 200:
        raise _songsterr_err(r, f"meta for song {song_id}")
    try:
        meta = r.json()
    except ValueError:
        raise HTTPException(status_code=502, detail="Songsterr meta returned invalid JSON")
    if not isinstance(meta, dict):
        raise HTTPException(status_code=502, detail="Songsterr meta returned unexpected shape")

    artist = meta.get("artist")
    artist_name = artist.get("name") if isinstance(artist, dict) else artist
    raw_tracks = meta.get("tracks")
    out: dict[str, Any] = {
        "songId": _first(meta, "id", "songId", default=song_id),
        "title": meta.get("title") or meta.get("songTitle") or "",
        "artist": artist_name or "",
        "tracks": [_norm_track(t) for t in raw_tracks if isinstance(t, dict)]
        if isinstance(raw_tracks, list)
        else [],
    }
    # Songsterr's live /api/meta tracks carry no id field; the list index is the
    # track identifier its player uses. Default missing trackIds to the index.
    for i, tr in enumerate(out["tracks"]):
        if tr.get("trackId") is None:
            tr["trackId"] = i
    rev_id = _extract_revision_id(meta)
    if rev_id is not None:
        out["revisionId"] = rev_id
    # CDN path hash for the per-track notation JSON (used by the alphaTex
    # fallback when a revision has no GP source); present on live meta.
    if meta.get("image"):
        out["image"] = meta["image"]
    return out


def _resolve_revision_id(song_id: int, meta: dict) -> int:
    """Revision id from meta; falls back to Songsterr's revisions list."""
    rev_id = meta.get("revisionId")
    if rev_id:
        return int(rev_id)
    r = _songsterr_get(f"/api/meta/{song_id}/revisions")
    if r.status_code == 200:
        try:
            revs = r.json()
        except ValueError:
            revs = None
        if isinstance(revs, list) and revs and isinstance(revs[0], dict):
            rid = _first(revs[0], "id", "revisionId")
            try:
                return int(rid)
            except (TypeError, ValueError):
                pass
    raise HTTPException(
        status_code=502,
        detail=f"Could not resolve a revision id for Songsterr song {song_id}",
    )


def _fetch_revision(rev_id: int) -> dict:
    r = _songsterr_get(f"/api/revision/{rev_id}")
    if r.status_code != 200:
        raise _songsterr_err(r, f"revision {rev_id}")
    try:
        rev = r.json()
    except ValueError:
        raise HTTPException(status_code=502, detail="Songsterr revision returned invalid JSON")
    if not isinstance(rev, dict):
        raise HTTPException(status_code=502, detail="Songsterr revision returned unexpected shape")
    return rev


def _download_source(url: str, dest: Path) -> None:
    """Stream a Guitar Pro source file to dest (atomic replace)."""
    if not url.startswith(("http://", "https://")):
        url = f"{SONGSTERR_BASE}{url if url.startswith('/') else '/' + url}"
    with _download_lock:
        tmp = dest.with_suffix(dest.suffix + ".part")
        with _session.get(url, timeout=60, stream=True) as r:
            if r.status_code != 200:
                raise _songsterr_err(r, f"source download ({url})")
            with tmp.open("wb") as f:
                for chunk in r.iter_content(chunk_size=65536):
                    f.write(chunk)
        os.replace(tmp, dest)


def _cached_tab(song_id: int) -> Optional[dict]:
    for ext in ("gp5", "atx"):
        tab = TABS_DIR / f"s{song_id}.{ext}"
        if tab.is_file():
            rev: Optional[int] = None
            sidecar: Any = None
            sidecar_path = TABS_DIR / f"s{song_id}.rev.json"
            if sidecar_path.is_file():
                try:
                    sidecar = json.loads(sidecar_path.read_text())
                    rev = int(sidecar.get("revisionId"))
                except (ValueError, TypeError, json.JSONDecodeError):
                    rev = None
            out = {"tabFile": f"tabs/{tab.name}", "revisionId": rev}
            if ext == "atx":
                # Additive hint: the cache is Songsterr-notation alphaTex, not GP.
                out["tabType"] = "alphatex"
                if isinstance(sidecar, dict) and sidecar.get("trackId") is not None:
                    try:
                        out["trackId"] = int(sidecar["trackId"])
                    except (TypeError, ValueError):
                        pass
            return out
    return None


def _fetch_track_json(song_id: int, rev_id: int, image: str, index: int) -> dict:
    """Fetch one per-track notation JSON document from Songsterr's CDN."""
    url = f"{SONGSTERR_CDN}/{song_id}/{rev_id}/{image}/{index}.json"
    r = _session.get(url, timeout=SONGSTERR_TIMEOUT)
    if r.status_code != 200:
        raise _songsterr_err(r, f"track {index} JSON for song {song_id} rev {rev_id}")
    try:
        data = r.json()
    except ValueError:
        raise HTTPException(
            status_code=502,
            detail=f"Songsterr track {index} JSON for song {song_id} returned invalid JSON",
        )
    if not isinstance(data, dict):
        raise HTTPException(
            status_code=502,
            detail=f"Songsterr track {index} JSON for song {song_id} returned unexpected shape",
        )
    return data


def _ensure_songsterr_tab(song_id: int, track_id: Optional[int] = None) -> dict:
    """Cache the song's tab into data/tabs/ if not already present.

    Preferred: the original Guitar Pro source (Songsterr `/api/revision/{id}`
    -> `source`). When the revision has no GP source, fall back to Songsterr's
    own per-track notation JSON from its CDN and convert it to alphaTex
    (`.atx`), which the frontend's alphaTab renderer reads natively.
    `track_id` selects the single track to convert in the fallback path — the
    app shows exactly one picked part, and converting everything (incl. drums,
    whose articulation names alphaTab 1.9 rejects) breaks the whole parse.
    """
    cached = _cached_tab(song_id)
    if cached:
        # The alphaTex cache is per (song, track): if the caller now wants a
        # different track than the cached conversion, re-convert.
        cached_track = cached.get("trackId")
        if not (cached.get("tabType") == "alphatex" and track_id is not None
                and cached_track is not None and cached_track != track_id):
            return cached
    meta = _fetch_meta(song_id)
    rev_id = _resolve_revision_id(song_id, meta)
    rev = _fetch_revision(rev_id)
    source = _first(rev, "source", "sourceUrl", "url", "file")
    if source and isinstance(source, str):
        dest = TABS_DIR / f"s{song_id}.gp5"
        _download_source(source, dest)
        (TABS_DIR / f"s{song_id}.rev.json").write_text(json.dumps({"revisionId": rev_id}))
        return {"tabFile": f"tabs/{dest.name}", "revisionId": rev_id}

    # --- no Guitar Pro source: Songsterr notation JSON -> alphaTex fallback ---
    image = meta.get("image")
    tracks_meta = meta.get("tracks") if isinstance(meta, dict) else None
    if not image or not isinstance(tracks_meta, list) or not tracks_meta:
        raise HTTPException(
            status_code=502,
            detail=f"Songsterr revision {rev_id} has no Guitar Pro source URL"
            " and no notation data on its CDN",
        )
    if track_id is None or track_id < 0 or track_id >= len(tracks_meta):
        track_id = 0
    try:
        track_json = _fetch_track_json(song_id, rev_id, str(image), int(track_id))
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001 — surfaced as a contract 502
        raise HTTPException(status_code=502, detail=f"Songsterr CDN fetch failed: {e}")
    tex = songsterr_tex.track_jsons_to_alphatex(meta, [track_json])
    dest = TABS_DIR / f"s{song_id}.atx"
    with _download_lock:
        tmp = dest.with_suffix(dest.suffix + ".part")
        tmp.write_text(tex)
        os.replace(tmp, dest)
    (TABS_DIR / f"s{song_id}.rev.json").write_text(
        json.dumps({"revisionId": rev_id, "type": "alphatex", "trackId": track_id})
    )
    return {
        "tabFile": f"tabs/{dest.name}",
        "revisionId": rev_id,
        "tabType": "alphatex",
        "trackId": track_id,
    }


# ---------------------------------------------------------------------------
# chords & lyrics (Songsterr ChordPro sheets)
# ---------------------------------------------------------------------------


def _cached_chords(song_id: int) -> Optional[dict]:
    chords = TABS_DIR / f"c{song_id}.json"
    if not chords.is_file():
        return None
    try:
        return json.loads(chords.read_text())
    except json.JSONDecodeError:
        return None


def _fetch_chords_meta(song_id: int) -> dict:
    """Songsterr chords metadata -> {songId, title, artist, chordpro: <hash>, ...}."""
    r = _songsterr_get(f"/api/chords/{song_id}")
    if r.status_code == 404:
        raise HTTPException(status_code=404, detail=f"no chords sheet for song {song_id}")
    if r.status_code != 200:
        raise _songsterr_err(r, f"chords for song {song_id}")
    try:
        meta = r.json()
    except ValueError:
        raise HTTPException(status_code=502, detail="Songsterr chords returned invalid JSON")
    if not isinstance(meta, dict):
        raise HTTPException(status_code=502, detail="Songsterr chords returned unexpected shape")
    return meta


def _fetch_chordpro_doc(song_id: int, rev_id: Any, chash: str) -> str:
    """Fetch the ChordPro document from Songsterr's chordpro CDN hosts."""
    path = f"{song_id}/{rev_id}/{chash}.chordpro"
    last: Optional[requests.Response] = None
    for url in (
        f"{SONGSTERR_CHORDPRO_CDN}/{path}",
        f"{SONGSTERR_BASE}/cdn/chordpro/{path}",
    ):
        r = _session.get(url, timeout=SONGSTERR_TIMEOUT, headers={"Accept": "text/plain"})
        if r.status_code == 200 and r.text.strip():
            return r.text
        last = r
    if last is None:
        raise HTTPException(status_code=502, detail="Songsterr chordpro fetch failed")
    raise _songsterr_err(last, f"chordpro document for song {song_id}")


def _ensure_songsterr_chords(song_id: int) -> dict:
    """Chords & lyrics for a Songsterr song, cached to data/tabs/c{song_id}.json.

    Two upstream steps: /api/chords/{id} gives the song title/artist plus a
    `chordpro` hash and `chordsRevisionId`; the actual ChordPro text (gzip,
    text/plain) lives at {songId}/{chordsRevisionId}/{hash}.chordpro on the
    chordpro hosts (www.songsterr.com/cdn/chordpro/ as origin fallback).
    """
    cached = _cached_chords(song_id)
    if cached:
        return cached
    meta = _fetch_chords_meta(song_id)
    chash = meta.get("chordpro")
    rev_id = meta.get("chordsRevisionId")
    if not chash or not rev_id:
        raise HTTPException(status_code=404, detail=f"no chords sheet for song {song_id}")
    text = _fetch_chordpro_doc(song_id, rev_id, str(chash))
    out: dict[str, Any] = {
        "songId": _first(meta, "songId", default=song_id),
        "chordsRevisionId": rev_id,
        "chordproHash": chash,
        "title": meta.get("title") or "",
        "artist": meta.get("artist") or "",
        "chordpro": text,
    }
    dest = TABS_DIR / f"c{song_id}.json"
    with _download_lock:
        tmp = dest.with_suffix(".json.part")
        tmp.write_text(json.dumps(out, ensure_ascii=False))
        os.replace(tmp, dest)
    return out


# ---------------------------------------------------------------------------
# state.json
# ---------------------------------------------------------------------------


def _read_state() -> dict:
    if not STATE_FILE.is_file():
        return {"songs": [], "setlists": []}
    try:
        state = json.loads(STATE_FILE.read_text())
    except json.JSONDecodeError:
        # Corrupt state must not brick the app; back it up and start fresh.
        backup = STATE_FILE.with_suffix(".corrupt.json")
        shutil.move(str(STATE_FILE), str(backup))
        return {"songs": [], "setlists": []}
    if not isinstance(state, dict):
        return {"songs": [], "setlists": []}
    state.setdefault("songs", [])
    state.setdefault("setlists", [])
    return state


def _write_state(state: dict) -> None:
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=2, ensure_ascii=False))
    os.replace(tmp, STATE_FILE)


# ---------------------------------------------------------------------------
# audio helpers
# ---------------------------------------------------------------------------


def _ffprobe_duration(path: Path) -> Optional[float]:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    try:
        out = subprocess.run(
            [
                ffprobe, "-v", "error", "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1", str(path),
            ],
            capture_output=True, text=True, timeout=30, check=True,
        ).stdout.strip()
        return round(float(out), 3)
    except (subprocess.SubprocessError, ValueError):
        return None


def _spotdl_bin() -> str:
    bin_path = os.environ.get("SPOTDL_BIN")
    if bin_path:
        return bin_path
    venv_candidate = Path(sys.executable).parent / "spotdl"
    if venv_candidate.is_file():
        return str(venv_candidate)
    found = shutil.which("spotdl")
    if found:
        return found
    raise HTTPException(status_code=500, detail="spotdl executable not found (is the venv active?)")


def _sanitize_filename(name: str) -> str:
    name = Path(name or "").name.strip()
    name = re.sub(r"[^\w.\- ()\[\]]", "_", name).strip("._") or "file"
    return name[:120]


def _unique_path(dest: Path) -> Path:
    """Never clobber an existing upload: append -1, -2, ... if taken."""
    if not dest.exists():
        return dest
    stem, suffix = dest.stem, dest.suffix
    n = 1
    while True:
        cand = dest.with_name(f"{stem}-{n}{suffix}")
        if not cand.exists():
            return cand
        n += 1


def _safe_media_path(path: str) -> Path:
    """Resolve data/<path>, refusing traversal outside data/."""
    if not path or path.strip("/") == "":
        raise HTTPException(status_code=400, detail="media path is required")
    root = DATA_DIR.resolve()
    p = (root / path).resolve()
    if p != root and root not in p.parents:
        raise HTTPException(status_code=400, detail="path escapes data/")
    return p


# ---------------------------------------------------------------------------
# app
# ---------------------------------------------------------------------------

app = FastAPI(title="Backline", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(StarletteHTTPException)
async def _http_exc(request: Request, exc: StarletteHTTPException):
    # Contract: errors are {"error": "..."}, not FastAPI's {"detail": ...}.
    return JSONResponse({"error": str(exc.detail)}, status_code=exc.status_code)


@app.exception_handler(RequestValidationError)
async def _validation_exc(request: Request, exc: RequestValidationError):
    return JSONResponse({"error": "Invalid request: " + str(exc)}, status_code=400)


@app.exception_handler(Exception)
async def _unhandled_exc(request: Request, exc: Exception):
    return JSONResponse({"error": f"Internal error: {exc}"}, status_code=500)


@app.get("/api/health", include_in_schema=False)
def health():
    return {"ok": True}


@app.get("/api/state")
def get_state():
    return _read_state()


@app.put("/api/state")
def put_state(body: dict = Body(...)):
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="state must be a JSON object")
    songs = body.get("songs")
    setlists = body.get("setlists")
    if not isinstance(songs, list) or not isinstance(setlists, list):
        raise HTTPException(status_code=400, detail='state must be {"songs": [...], "setlists": [...]}')
    with _state_lock:
        _write_state(body)
    return body


@app.api_route("/api/songsterr/search", methods=["GET", "POST"])
def songsterr_search(q: str = Query(..., min_length=1)):
    return _fetch_search(q)


@app.get("/api/songsterr/meta/{song_id}")
def songsterr_meta(song_id: int):
    return _fetch_meta(song_id)


@app.post("/api/tab/fetch")
def tab_fetch(body: dict = Body(...)):
    song_id = _first(body, "songId", default=None)
    try:
        song_id = int(song_id)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="body must include integer songId")
    track_id = body.get("trackId")
    try:
        track_id = int(track_id) if track_id is not None else None
    except (TypeError, ValueError):
        track_id = None
    # .gp source keeps all tracks (the client hides all but the picked one);
    # the alphaTex fallback converts exactly the picked track.
    return _ensure_songsterr_tab(song_id, track_id)


@app.post("/api/songsterr/video-points/{song_id}/{rev_id}")
@app.get("/api/songsterr/video-points/{song_id}/{rev_id}")
def songsterr_video_points(song_id: int, rev_id: int):
    r = _songsterr_get(f"/api/video-points/{song_id}/{rev_id}/list")
    if r.status_code != 200:
        raise _songsterr_err(r, f"video-points for song {song_id} rev {rev_id}")
    try:
        return r.json()
    except ValueError:
        raise HTTPException(status_code=502, detail="Songsterr video-points returned invalid JSON")


@app.get("/api/songsterr/chords/{song_id}")
def songsterr_chords(song_id: int):
    return _ensure_songsterr_chords(song_id)


@app.post("/api/media/songsterr-tab/{song_id}")
def media_songsterr_tab(song_id: int):
    return _ensure_songsterr_tab(song_id)


@app.post("/api/media/upload-tab")
async def upload_tab(file: UploadFile = File(...)):
    dest = _unique_path(UPLOADS_DIR / _sanitize_filename(file.filename or ""))
    with dest.open("wb") as f:
        while chunk := await file.read(1024 * 1024):
            f.write(chunk)
    return {"tabFile": f"uploads/{dest.name}"}


@app.post("/api/media/upload-audio")
async def upload_audio(file: UploadFile = File(...)):
    dest = _unique_path(AUDIO_DIR / _sanitize_filename(file.filename or ""))
    with dest.open("wb") as f:
        while chunk := await file.read(1024 * 1024):
            f.write(chunk)
    return {"audioFile": f"audio/{dest.name}", "duration": _ffprobe_duration(dest)}


# ---------------------------------------------------------------------------
# background download jobs (spotdl runs in a thread, progress via stderr)
# ---------------------------------------------------------------------------

_JOBS: dict[str, dict[str, Any]] = {}
_JOBS_LOCK = threading.Lock()
_JOB_SLOTS = threading.Semaphore(2)  # max concurrent spotdl processes
_AUDIO_EXTS = {".mp3", ".m4a", ".ogg", ".opus", ".wav", ".flac"}
_PROGRESS_RE = re.compile(r"(\d{1,3})%")


def _new_job(query: str, song_id: Optional[str]) -> dict[str, Any]:
    job: dict[str, Any] = {
        "id": uuid.uuid4().hex[:10],
        "query": query,
        "songId": song_id,
        "status": "queued",       # queued | running | done | error
        "progress": 0,
        "message": "Queued",
        "audioFile": None,
        "duration": None,
        "title": None,
        "error": None,
        "createdAt": time.time(),
    }
    with _JOBS_LOCK:
        # keep the list bounded: drop oldest terminal jobs beyond 40
        terminal = [j for j in _JOBS.values() if j["status"] in ("done", "error")]
        if len(terminal) > 40:
            for j in sorted(terminal, key=lambda x: x["createdAt"])[: len(terminal) - 40]:
                _JOBS.pop(j["id"], None)
        _JOBS[job["id"]] = job
    return job


def _job_public(job: dict[str, Any]) -> dict[str, Any]:
    keys = ("id", "query", "songId", "status", "progress", "message",
            "audioFile", "duration", "title", "error", "createdAt")
    return {k: job.get(k) for k in keys}


def _newest_audio_file(before: set[str], started: float) -> Optional[Path]:
    produced = sorted(
        (p for p in AUDIO_DIR.iterdir()
         if p.is_file() and p.name not in before and p.suffix.lower() in _AUDIO_EXTS),
        key=lambda p: p.stat().st_mtime,
    )
    if produced:
        return produced[-1]
    fallback = sorted(
        (p for p in AUDIO_DIR.iterdir() if p.is_file() and p.stat().st_mtime >= started),
        key=lambda p: p.stat().st_mtime,
    )
    return fallback[-1] if fallback else None


def _spotdl_cmd(query: str, output_dir: Optional[str] = None) -> list[str]:
    """spotdl invocation. Python buffers stdout in 8KB blocks when piped, which
    swallows all progress output until exit — run its python entry script with
    -u (unbuffered) when the bin is a python script; other bins (tests) run as-is."""
    bin_path = _spotdl_bin()
    out = output_dir or str(AUDIO_DIR)
    try:
        first = open(bin_path, "r", errors="replace").readline()
    except OSError:
        first = ""
    if "python" in first:  # python console-script shim → force line buffering
        return [sys.executable, "-u", bin_path, "download", query, "--output", out, "--threads", "1"]
    return [bin_path, "download", query, "--output", out, "--threads", "1"]


def _run_spotdl_job(job: dict[str, Any]) -> None:
    with _JOB_SLOTS:
        if job["status"] == "error":  # cancelled while queued
            return
        job["status"] = "running"
        job["message"] = "Starting downloader…"
        started = time.time()
        # per-job staging dir: with 2 concurrent downloads, a "newest file in
        # AUDIO_DIR" scan would sometimes grab the OTHER job's file — staging
        # makes the job↔file assignment exact.
        staging = AUDIO_DIR / f".staging-{job['id']}"
        staging.mkdir(parents=True, exist_ok=True)
        cmd = _spotdl_cmd(job["query"], str(staging))
        try:
            # spotdl/yt-dlp only stream their progress bars when stdout is a
            # terminal — a pipe gets nothing until the process exits. Give them
            # a pty and read from the master side.
            import pty as _pty
            master_fd, slave_fd = _pty.openpty()
            try:
                proc = subprocess.Popen(
                    cmd, cwd=str(BASE_DIR), stdin=subprocess.DEVNULL,
                    stdout=slave_fd, stderr=slave_fd,
                    close_fds=True,
                )
            finally:
                os.close(slave_fd)
            ansi = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")
            carry = ""
            timed_out = False
            try:
                while True:
                    try:
                        chunk = os.read(master_fd, 4096)
                    except OSError:
                        break
                    if not chunk:
                        break
                    carry += ansi.sub("", chunk.decode("utf-8", errors="replace"))
                    lines = re.split(r"[\r\n]", carry)
                    carry = lines[-1]
                    for line in lines[:-1]:
                        line = line.strip()
                        if not line:
                            continue
                        m = _PROGRESS_RE.search(line)
                        if m:
                            pct = min(99, max(0, int(m.group(1))))
                            job["progress"] = max(job["progress"], pct)
                        low = line.lower()
                        if "download" in low or "searching" in low or "processing" in low:
                            job["message"] = line[:120]
                    if time.time() - started > SPOTDL_TIMEOUT:
                        proc.kill()
                        timed_out = True
                        break
            finally:
                try:
                    os.close(master_fd)
                except OSError:
                    pass
            if timed_out:
                raise TimeoutError("spotdl timed out")
            code = proc.wait(timeout=30)
            if code != 0:
                raise RuntimeError("spotdl failed (exit %s)" % code)
            produced = [p for p in staging.iterdir()
                        if p.is_file() and p.suffix.lower() in _AUDIO_EXTS]
            if not produced:
                raise RuntimeError("spotdl produced no audio file")
            dest = _unique_path(AUDIO_DIR / produced[0].name)
            shutil.move(str(produced[0]), str(dest))
            for extra in produced[1:]:
                shutil.move(str(extra), str(_unique_path(AUDIO_DIR / extra.name)))
            title = dest.stem
            if " - " in title:
                title = title.split(" - ", 1)[1]
            job["audioFile"] = f"audio/{dest.name}"
            job["duration"] = _ffprobe_duration(dest)
            job["title"] = title
            job["message"] = f"Got: {dest.stem}"
            job["progress"] = 100
            job["message"] = "Done"
            job["status"] = "done"
        except Exception as e:  # noqa: BLE001 — surfaced verbatim to the client
            job["status"] = "error"
            job["message"] = "Failed"
            job["error"] = str(e)[:300]
        finally:
            shutil.rmtree(staging, ignore_errors=True)


@app.post("/api/download")
def start_download(body: dict = Body(...)):
    """Start a background spotdl job: {query, songId?} -> {jobId}."""
    query = str(_first(body, "query", default="") or "").strip()
    if not query:
        raise HTTPException(status_code=400, detail="body must include query (Spotify URL or 'Artist - Title')")
    song_id = body.get("songId")
    job = _new_job(query, str(song_id) if song_id else None)
    threading.Thread(target=_run_spotdl_job, args=(job,), daemon=True).start()
    return {"jobId": job["id"], "job": _job_public(job)}


@app.get("/api/jobs")
def list_jobs():
    with _JOBS_LOCK:
        jobs = sorted(_JOBS.values(), key=lambda j: j["createdAt"], reverse=True)
    return [_job_public(j) for j in jobs]


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")
    return _job_public(job)


@app.post("/api/audio/spotdl")
def audio_spotdl(body: dict = Body(...)):
    query = str(_first(body, "query", default="") or "").strip()
    if not query:
        raise HTTPException(status_code=400, detail="body must include query (Spotify URL or 'Artist - Title')")
    before = {p.name for p in AUDIO_DIR.iterdir()}
    started = time.time()
    cmd = [_spotdl_bin(), "download", query, "--output", str(AUDIO_DIR), "--threads", "1"]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=SPOTDL_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail="spotdl timed out")
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-5:]
        raise HTTPException(status_code=502, detail="spotdl failed: " + " | ".join(tail))

    produced = sorted(
        (p for p in AUDIO_DIR.iterdir()
         if p.is_file() and p.name not in before and p.suffix.lower() in {".mp3", ".m4a", ".ogg", ".opus", ".wav", ".flac"}),
        key=lambda p: p.stat().st_mtime,
    )
    if not produced:
        produced = sorted(
            (p for p in AUDIO_DIR.iterdir() if p.is_file() and p.stat().st_mtime >= started),
            key=lambda p: p.stat().st_mtime,
        )
    if not produced:
        raise HTTPException(status_code=502, detail="spotdl produced no audio file")
    dest = produced[-1]
    title = dest.stem
    # spotdl names files "<artists> - <title>.<ext>"; keep the readable tail.
    if " - " in title:
        title = title.split(" - ", 1)[1]
    return {"audioFile": f"audio/{dest.name}", "duration": _ffprobe_duration(dest), "title": title}


@app.get("/api/media/{media_path:path}")
def get_media(media_path: str):
    p = _safe_media_path(media_path)
    if not p.is_file():
        raise HTTPException(status_code=404, detail=f"media not found: {media_path}")
    return FileResponse(p)


@app.delete("/api/media/{media_path:path}")
def delete_media(media_path: str):
    p = _safe_media_path(media_path)
    if not p.is_file():
        raise HTTPException(status_code=404, detail=f"media not found: {media_path}")
    p.unlink()
    # Drop the bookkeeping sidecar next to a cached Songsterr tab.
    sidecar = p.with_name(p.stem + ".rev.json")
    if sidecar.is_file():
        sidecar.unlink()
    return {"ok": True, "deleted": media_path}


# static/ last, so /api/* routes always win; "/" serves the SPA shell.
@app.get("/", include_in_schema=False)
def index():
    index_html = STATIC_DIR / "index.html"
    if not index_html.is_file():
        return JSONResponse({"error": "static/index.html not found"}, status_code=404)
    return FileResponse(index_html)


app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")

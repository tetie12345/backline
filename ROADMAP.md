# Backline — feature roadmap & plans

Plans for new features, each scoped against the actual codebase (server.py FastAPI
backend, static/ SPA, static/js/audio/* modules, alphaTab integration). Priorities
assume the app's core promise: rehearse a setlist like a real show.

---

## 1. Metronome sound & volume options — P1, ~1–2 h  ✅ *implemented*

**Why:** the click is one-size-fits-all; players want a quieter/louder or softer
sound and sometimes a different accent voice.

**Plan:**
- `static/js/audio/metronome.js`: replace the hardcoded `CLICK_HZ`/`CLICK_S`/
  `CLICK_GAIN` tables with per-instance options: `new Metronome(bpm, { sound:
  'click' | 'woodblock' | 'beep' | 'cowbell', volume: 0..1 })`. Sound presets are
  small tables `{freq, dur, gain, type}` (woodblock = 2 short sine bursts at
  ~800/1600 Hz with fast decay; cowbell = two detuned squares through a bandpass).
- `player.js` count-in + during-song metronomes read `setlist.settings.metronomeSound`
  and `.metronomeVolume`.
- `setlists.js` editor: add a sound `<select>` and volume `<input type=range>` next
  to the existing metronome checkboxes; persisted via the normal `store.save()`.
- Test: oscillator-count instrumentation (same as the bug-hunt session) + listen.

---

## 2. Loop a section by clicking the tab — P1, ~2–3 h

**Why:** A/B loop exists on the audio timeline; guitarists think in **bars**.

**Plan:**
- alphaTab exposes click events with the clicked beat/bar (`api.stateChanged` /
  `clicked` events carry the model position). In `static/js/views/player.js`, when
  "bar-loop mode" is armed (new small toggle `□` next to A/B), clicking a bar sets
  A at that bar's start tick and the next click sets B at the clicked bar's end.
- Convert ticks → ms via the module's `msAtTick()` (already in the contract) and
  feed the existing `S.loopA/S.loopB` audio-time loop — zero changes to the loop
  engine; the offset is applied since both values live on the score timeline.
- Draw the selected bar range: alphaTab highlights via `api.selectElements`? If
  unavailable, draw a translucent overlay on the bars using their bounding boxes.
- Persist nothing (session-only); works in external-media mode since the mapping
  is score→audio through the same offset used for the cursor.

---

## 3. Practice statistics & history — P1, ~1–2 h  ✅ *implemented (stats + setlist run report)*

**Why:** "how often did I actually practice this set?" is the motivation loop.

**Plan:**
- `state.json` song gains `playCount`, `lastPracticedAt`, `secondsPracticed`;
  setlist gains `runCount`, `lastRunAt`.
- `player.js`: `beginPlayback()` bumps `playCount`/`lastPracticedAt`; the rAF loop
  already knows played seconds — accumulate into `secondsPracticed` on stop/next
  (flush every 10 s to survive crashes).
- Library card + setlist list show "last played 2d ago · ×14"; a small stats card
  in the Library header: songs practiced this week, total hours.
- No backend change (state.json carries it).

---

## 4. Setlist export / import — P1, ~1 h  ✅ *implemented in this session*

**Why:** share a setlist between machines/bands; back up the library.

**Plan:**
- Export: serialize a setlist (+ the songs it references, minus audio paths)
  to a `.backline.json` file downloaded via a blob URL. ✅
- Import: file picker validates shape (songs + setlist), assigns fresh ids,
  merges into `store.state`, saves via the existing `PUT /api/state`. ✅
- No backend change. ✅

---

## 5. Tempo training (slow-down practice) — P2, ~1–2 h

**Why:** practice the hard solo at 70 % then ramp up — with pitch preserved.

**Plan:**
- Speed control in the transport: `50 % … 125 %` (stepper + display).
- `audio.playbackRate = speed` with `audio.preservesPitch = true` (Chromium
  supports it; Electron inherits).
- The alphaTab external-media wiring ALREADY maps `playbackRate` both ways
  (`handler.playbackRate` + `onRate` → `at.playbackSpeed`), so the cursor keeps
  sync automatically — verify and pin with a test.
- Loop + tempo combined is the natural practice loop (slow loop on the hard bar).

---

## 6. Chords & lyrics overlay — P2, ~2–4 h

**Why:** Singers/bandleaders want the chords; Songsterr exposes a ChordPro
endpoint (`/api/chords/{songId}`) already reachable through the backend proxy.

**Plan:**
- Backend: `GET /api/songsterr/chords/{songId}` passthrough (mirror video-points).
- Frontend: a "Chords" side card in the player: rendered ChordPro (parse the small
  subset: `{name}`, chord-over-lyric lines) with a font-size control.
- Sync: chords are static — add a "jump to section" list from the tab's markers
  (alphaTab marker texts are already in the converted alphaTex `\section`s).

---

## 7. Setlist run report — P2, ~1 h

**Why:** end a rehearsal with what actually happened.

**Plan:**
- Player accumulates per-song seconds during a run (already computed for stats).
- On "Setlist finished", show a modal: songs played/skipped, total time, tuning
  changes made, notes added during the run; "Save as practice log" → appended to
  `state.practiceLog[]` (capped at 100 entries).

---

## 8. Switch guitar part without leaving the show — P2, ~2 h

**Why:** bands pick parts late; forcing a re-add is friction.

**Plan:**
- Backend: `POST /api/tab/fetch` already converts one track — extend the cache to
  key by (song, track): `s{id}-t{track}.atx` so multiple parts coexist.
- Wizard/`Edit song` stores `altParts: [trackId...]` for songs with several guitar
  tracks (from meta).
- Player: a small "part" dropdown in the transport; switching loads the sibling
  .atx (instant, local) and keeps the cursor position.

---

## 9. Spotify playlist import — P3, ~4 h+

**Why:** "make a setlist from my playlist" is the #1 onboarding ask.

**Plan:**
- spotdl can resolve a playlist to tracks (`spotdl save <url>` → JSON).
- Backend: `POST /api/import/spotify {url}` → runs `spotdl save` to a temp file,
  returns the track list; frontend shows a checklist → creates N songs (no audio)
  → optional "download all" (queues background jobs — the job system already
  caps concurrency at 2).
- Risks: playlist metadata needs Spotify API access (spotdl embeds a fallback);
  rate-limit friendly batching.

---

## 10. Performance mode (gig screen) — P2, ~1–2 h

**Why:** on stage you want huge text and four buttons.

**Plan:**
- A full-screen player variant: giant song title + next song, big ▶/⏭/loop
  buttons, tab optional (hideable), keyboard-only operation (space/←/→).
- Global hotkey remapping persisted (`state.settings.hotkeys`).
- Natural extension: Bluetooth page-turner pedals are just keyboards — works
  for free once hotkeys are remappable.

---

## 11. Packaged installer — P3, ~4 h+

- `electron-builder` target: AppImage + .deb (Linux first). Bundle `venv/` via a
  post-build step or switch the backend to `uv`-managed embeddable python.
- Windows later (ffmpeg bundling differs).

---

## 12. Multi-instrument support (bass first) — P3, ~3 h

- Tuner string-count 4–7 (the tuner already handles arbitrary tunings via the
  note list — UI just needs 4-string cells and bass octave fixes).
- alphaTab track filter already supports any track; the "guitar-only" limits in
  the wizard (track filter + alphaTex converter's percussion rejection) are the
  places to relax.

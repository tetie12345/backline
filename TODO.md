# TODO — known remaining items (written at end of the bug-fixing session)

All bugs reported on the bug-hunt session were addressed; the list below is what
could NOT be verified or finished before the deadline, ordered by importance.

## Needs real-world verification (couldn't be tested headless)

1. **Tuner with a real microphone.** The tuner logic (MPM pitch detection) is
   unit-verified against synthetic signals (all strings E2–E4 + drop-C, ±0 cents,
   noise rejected) and the UI flow is verified in-browser with the mic unavailable.
   What is NOT verified: real-guitar detection quality through Electron on this
   machine (PipeWire/Wayland mic access, gain levels, detection latency). If
   strings don't light up while playing: check the mic works in the app (the
   readout shows Hz when it hears something), and consider lowering
   `CONF_FLOOR` in `static/js/audio/tuner.js` (currently 0.5) or the ±10-cent
   match window / 3-detection sustain in `showTuner()` in player.js.
2. **Metronome audibility.** Clicks are verified SCHEDULED (oscillator counting:
   12 clicks during a 3s window at 120 BPM in the app) and sample-accurate per
   the audio-module tests, but actual loudness through the user's output device
   is unverifiable headless. If clicks are too quiet: raise `CLICK_GAIN` /
   `CLICK_S` in `static/js/audio/metronome.js`, or add a metronome-volume
   slider (alphaTab's `setMetronomeVolume` only applies to synth playback).
   The new beat-dot in the transport shows the beat visually regardless.
3. **Autoscroll feel during real playback.** The follower targets alphaTab's
   actual scroller (`div.alphaTab`) and cursor (`.at-cursor-bar`) — selector and
   scroll action verified — but smoothness during a long real song in the
   desktop window wasn't verifiable headless. If scrolling feels jumpy, lower
   the 120 ms throttle in `autoScrollTab()` or ease the scroll (smooth scrollBy).

## Known smaller gaps

4. **spotdl text-query mismatches.** With a plain-text query ("Artist - Title")
   spotdl picks its best match — occasionally a live version or wrong track.
   Using a Spotify URL always matches exactly. The job message now shows the
   matched file ("Got: <name>") on the card so mismatches are visible; a future
   improvement could show a pick-list of candidates before downloading.
5. **Running downloads don't survive an app restart.** Jobs are in-memory; if
   the app closes mid-download that job is lost (finished files remain on disk
   and can be re-attached via Edit song → Replace/add audio). Persisting a job
   queue to `data/` would fix this.
6. **Tab audio drift is handled by a manual offset.** The per-song sync offset
   (←/→ keys) is linear; songs whose recording tempo differs from the tab drift
   progressively. A piecewise calibration (tap-along beat mapping) would fix
   long songs; the Songsterr `video-points` endpoint is already wired in the
   backend and could seed such a mapping when the audio is the same video.
7. **Loop song (🔁) + section loop (A/B) interplay:** enabling song-loop while
   an A/B loop is active makes the A/B loop win inside its range; a combined
   "loop modes" model would be cleaner.
8. **Windows/macOS packaging** (pyinstaller / electron-builder) — the app is
   launched via `backline.sh`; a proper installable bundle was out of scope.

## Verified working this session

- Next song / skip: works in setlist AND single-song mode; ceremony has an
  always-reachable "⏭ Skip song" button on every screen (pause/tuner/count-in).
- Tuning-change ceremony: loosened auto-match (±10 cents, 3-frame sustain),
  per-string live cents display, Enter key to accept, mic-failure fallback.
- Metronome: clicks verified scheduled (oscillator counting) + louder + beat
  indicator dot in the transport.
- Loop: song loop toggle + A/B loop with A-double-press to clear, verified
  snapping back to A and clearing.
- Autoscroll: follower on alphaTab's real scroller, verified selectors/geometry.
- Downloads: per-job staging dirs (no more cross-assignment between concurrent
  downloads), matched-file name shown on the card, pty-driven real progress.

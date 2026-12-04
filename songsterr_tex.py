"""Songsterr per-track notation JSON -> alphaTex converter.

Songsterr does not always keep the original Guitar Pro file for a song (its
`/api/revision/{id}` response has no `source` URL). When that happens the
backend falls back to Songsterr's own per-track notation format: one JSON
document per track on its CDN, fetched as

    {SONGSTERR_CDN}/{songId}/{revisionId}/{image}/{trackIndex}.json

(`image` = CDN path hash from `/api/meta/{songId}`, trackIndex = 0-based index
into meta.tracks). This module converts those track JSON documents into a
single multi-track alphaTex document that alphaTab (the frontend renderer,
pinned 1.9.0) reads natively.

Grammar notes verified against alphaTab's own alphaTex parser
(packages/alphatab/src/importer/alphaTex/* @ v1.9.0):

- Bars end with `|`; bar-level tags (`\\ts`, `\\ks`, `\\section`, `\\tempo`)
  precede the beats of their bar. Duration changes (`:8`) are sticky; tuplet
  (`{tu n d}`) and dot (`{d}`/`{dd}`) effects are per-beat.
- A beat is a rest `r`, a single note `fret.string`, or a chord `(n.s n.s ...)`.
  A tied note is written with the literal fret `-` (`-.3` ties to the previous
  note on string 3).
- Note effects are inline braces (`{h}`, `{sl}`, `{lr}`, `{pm}`, `{g}`,
  `{b (v1 v2)}`, `{be (off val off val)}` for exact bend points, ...). A brace
  block after a note first tries note effects, then falls back to beat effects.
- Beats carry grace (`{gr onbeat}`), dynamics (`{dy f}`), dots, tuplets and
  annotations (`{txt "..."}`).
- Percussion staves declare `\\instrument percussion` and write articulation
  names (e.g. `"Kick (hit)"`) instead of frets; Songsterr stores the General
  MIDI percussion number in the note's `fret` field.
- Songsterr bend points use Guitar Pro's raw scale: position 0-60 (same as
  alphaTab's BendPoint.MaxPosition) and `tone` in 1/25 semitone units; alphaTab
  bend values are quarter tones (1 value = 1/2 semitone), so value = tone/12.5.

Songsterr measure/beat JSON reference (see the song 444 sample):

- track: {name, instrumentId (GM program or 1024 = drums), instrument,
  tuning: [midi, ...] high string first, strings, frets, volume, balance,
  measures: [{voices: [{rest?, beats: [...]}], signature?, marker?, rest?,
  keySignature?: {accidentalCount, mode}}], automations: {tempo: [...]}}
- beat: {rest?, notes: [{fret, string, rest?, tie?, hp?, ghost?, dead?,
  staccato?, accentuated?, leftHandVibrato?, slide?: "legato"|"shift"|...,
  bend?: {tone, points: [{position 0-60, tone}]}}, ...], type (base duration
  denominator), duration: [num, den], dots?, tuplet?, tupletStart?,
  tupletStop?, graceNote?: "onBeat"|"beforeBeat", velocity?: "f"|"ff"|...,
  letRing?, palmMute?, text?: {text}, pickStroke?}
"""

from __future__ import annotations

from typing import Any, Iterable, Optional

# Songsterr marks a percussion part with this pseudo instrument id; every other
# value is a General MIDI program number.
DRUM_INSTRUMENT_ID = 1024

# alphaTab PercussionMapper._instrumentArticulationNames (v1.9.0): alphaTex
# articulation name -> uniqueId "<display>.<gm>". Reversed here so the General
# MIDI percussion number Songsterr stores in `fret` resolves to a name.
_PERCUSSION_NAMES: dict[int, str] = {
    35: "Kick (hit)",
    36: "Kick (hit) 2",
    37: "Snare (side stick)",
    38: "Snare (hit)",
    39: "Snare (side stick)",
    40: "Snare (hit)",
    41: "Very Low Tom (hit)",
    42: "Hi-Hat (closed)",
    43: "Very Low Tom (hit)",
    44: "Pedal Hi-Hat (hit)",
    45: "Low Tom (hit)",
    46: "Hi-Hat (open)",
    47: "Mid Tom (hit)",
    48: "High Tom (hit)",
    49: "Crash high (hit)",
    50: "High Floor Tom (hit)",
    51: "Ride (middle)",
    52: "China (hit)",
    53: "Ride (bell)",
    55: "Splash (hit)",
    56: "Cowbell medium (hit)",
    57: "Crash medium (hit)",
    91: "Snare (rim shot)",
    92: "Hi-Hat (half)",
    93: "Ride (edge)",
    94: "Ride (choke)",
    95: "Splash (choke)",
    96: "China (choke)",
    97: "Crash high (choke)",
    98: "Crash medium (choke)",
    99: "Cowbell low (hit)",
    100: "Cowbell low (tip)",
    101: "Cowbell medium (tip)",
    102: "Cowbell high (hit)",
    103: "Cowbell high (tip)",
}
_PERCUSSION_DEFAULT = "Kick (hit) 2"

_NOTE_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")

# Songsterr tuplet counts alphaTab draws as n-over-d tuplets.
_TUPLET_TIMES = {3: 2, 5: 4, 6: 4, 7: 4, 9: 8, 10: 8, 11: 8, 12: 8}

# Songsterr slide vocabulary -> alphaTex note effects. Combos concatenate the
# names, e.g. "belowlegato" = in-slide from below plus a legato out-slide.
_SLIDE_EFFECTS = {
    "legato": "sl",      # legato slide out
    "shift": "ss",       # shift slide out
    "below": "sib",      # slide into from below
    "above": "sia",      # slide into from above
    "upwards": "sou",    # slide out upwards
    "downwards": "sod",  # slide out downwards
}

# Songsterr dynamics -> alphaTab {dy} dynamics (Guitar Pro letters).
_DYNAMICS = {"ppp", "pp", "p", "mp", "mf", "f", "ff", "fff"}

# Songsterr harmonics -> alphaTex note effects.
_HARMONIC_EFFECTS = {
    "natural": "nh",
    "artificial": "ah",
    "pinch": "ph",
    "semi": "sh",
    "tapped": "th",
    "feedback": "fh",
}

# Major/minor key names from an accidental count (-7..7) per alphaTab's
# AlphaTex1EnumMappings.keySignature.
_MAJOR_KEYS = {0: "cmajor", 1: "gmajor", 2: "dmajor", 3: "amajor", 4: "emajor",
               5: "bmajor", 6: "f#major", 7: "c#major", -1: "fmajor",
               -2: "bbmajor", -3: "ebmajor", -4: "abmajor", -5: "dbmajor",
               -6: "gbmajor", -7: "cbmajor"}
_MINOR_KEYS = {0: "aminor", 1: "eminor", 2: "bminor", 3: "f#minor", 4: "c#minor",
               5: "g#minor", 6: "d#minor", 7: "a#minor", -1: "dminor",
               -2: "gminor", -3: "cminor", -4: "fminor", -5: "bbminor",
               -6: "ebminor", -7: "abminor"}


def _midi_to_note(midi: int) -> str:
    """MIDI note number -> note name like "E4" / "A2" (C4 = 60)."""
    midi = int(midi)
    return f"{_NOTE_NAMES[midi % 12]}{midi // 12 - 1}"


def _tex_str(value: str) -> str:
    """Quote/escape a string literal for alphaTex (double-quote form)."""
    out = []
    for ch in str(value):
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch in ("\n", "\r"):
            out.append(" ")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


def _key_signature_name(accidental_count: Any, mode: Any) -> Optional[str]:
    try:
        count = int(accidental_count or 0)
    except (TypeError, ValueError):
        return None
    if str(mode or "").lower() == "minor":
        return _MINOR_KEYS.get(count)
    return _MAJOR_KEYS.get(count)


def _beat_is_rest(beat: dict) -> bool:
    if beat.get("rest"):
        return True
    notes = beat.get("notes")
    if not notes:
        return True
    return all(n.get("rest") for n in notes if isinstance(n, dict))


def _bend_effects(bend: dict) -> str:
    """Songsterr bend (exact GP-scale points) -> alphaTex {be (...)} effect."""
    args = []
    for p in bend.get("points") or []:
        if not isinstance(p, dict):
            continue
        pos = int(p.get("position") or 0)   # Songsterr already 0-60
        tone = float(p.get("tone") or 0)    # 1/25 semitone units
        value = int(round(tone / 12.5))     # -> quarter tones (1/2 semitone)
        pos = max(0, min(60, pos))
        value = max(-12, min(12, value))
        args.append(f"{pos} {value}")
    if not args:
        return ""
    return "be (" + " ".join(args) + ")"


def _slide_effects(value: str) -> str:
    """A Songsterr slide value -> one or two alphaTex slide effects."""
    value = str(value)
    if value in _SLIDE_EFFECTS:
        return _SLIDE_EFFECTS[value]
    found: list[str] = []
    rest = value
    while rest:
        for name in sorted(_SLIDE_EFFECTS, key=len, reverse=True):
            if rest.startswith(name):
                found.append(_SLIDE_EFFECTS[name])
                rest = rest[len(name):]
                break
        else:
            return ""  # unknown slide variant: drop silently
    return " ".join(dict.fromkeys(found))


def _note_effects(beat: dict, note: dict, hammer_destination_exists: bool) -> str:
    """All alphaTex note-level effects for one Songsterr note."""
    effects: list[str] = []
    if note.get("hp") and hammer_destination_exists:
        # Songsterr marks hammer/pull origin notes exactly like alphaTab's
        # isHammerPullOrigin (verified on real data: "0h3p0" marks the 0 and
        # the 3, and m39's onBeat grace hammering into the main note marks the
        # grace). The slur needs a same-string note ahead to land on.
        effects.append("h")
    slide = note.get("slide")
    if slide:
        eff = _slide_effects(slide)
        if eff:
            effects.extend(eff.split(" "))
    if note.get("leftHandVibrato"):
        effects.append("v")
    if note.get("ghost"):
        effects.append("g")
    # note: "dead" is handled in _note_token as the `x.<string>` fret syntax —
    # there is no {x} property in alphaTab 1.9.
    if note.get("staccato"):
        effects.append("st")
    acc = note.get("accentuated")
    if acc in ("normal", "ac"):
        effects.append("ac")
    elif acc in ("heavy", "hac"):
        effects.append("hac")
    elif acc in ("tenuto", "ten"):
        effects.append("ten")
    if beat.get("letRing"):
        effects.append("lr")
    if beat.get("palmMute"):
        effects.append("pm")
    harmonic = note.get("harmonic") or beat.get("harmonic")
    if isinstance(harmonic, str) and harmonic in _HARMONIC_EFFECTS:
        effects.append(_HARMONIC_EFFECTS[harmonic])
    bend = note.get("bend")
    if isinstance(bend, dict):
        eff = _bend_effects(bend)
        if eff:
            effects.append(eff)
    return "{" + " ".join(effects) + "}" if effects else ""


def _note_token(note: dict, beat: dict, percussion: bool,
                hammer_destination_exists: bool) -> str:
    if percussion:
        try:
            gm = int(note.get("fret"))
        except (TypeError, ValueError):
            gm = 36
        return _tex_str(_PERCUSSION_NAMES.get(gm, _PERCUSSION_DEFAULT))
    string = int(note.get("string") or 1)
    if note.get("tie"):
        # Tied note: literal `-` fret ties to the previous note on this string;
        # other note effects may still apply on top of the tie.
        token = f"-.{string}"
    elif note.get("dead"):
        # Dead/muted note: alphaTex dead-note syntax is `x` in the fret slot
        # ("x.3"). Dead notes carry NO note effects in alphaTab 1.9 — any
        # property block after an `x` note is "Unrecognized property" and
        # kills the whole parse (verified against the vendored parser).
        return f"x.{string}"
    else:
        fret = note.get("fret")
        fret = int(fret) if fret is not None else 0
        token = f"{fret}.{string}"
    eff = _note_effects(beat, note, hammer_destination_exists)
    if eff:
        token += eff
    return token


def _beat_props(beat: dict) -> str:
    props: list[str] = []
    tuplet = beat.get("tuplet")
    if tuplet and int(tuplet) != 1:
        n = int(tuplet)
        d = _TUPLET_TIMES.get(n)
        if d:
            # alphaTab 1.9 requires multi-arg property values in parens:
            # `{tu (3 2)}` — bare `{tu 3 2}` raises severity-1
            # "Property args should be wrapped into parenthesis." per beat.
            props.append(f"tu ({n} {d})")
    dots = beat.get("dots")
    if dots == 1 or beat.get("dotted"):
        props.append("d")
    elif dots == 2:
        props.append("dd")
    grace = beat.get("graceNote")
    if grace:
        g = str(grace).lower()
        if g in ("onbeat", "beforebeat", "bendgrace", "ob", "bb", "b"):
            props.append(f"gr {g}")
        else:
            props.append("gr beforebeat")
    velocity = beat.get("velocity")
    if velocity and str(velocity) in _DYNAMICS:
        props.append(f"dy {velocity}")
    text = beat.get("text")
    if isinstance(text, dict) and text.get("text"):
        props.append(f"txt {_tex_str(str(text['text']))}")
    stroke = beat.get("pickStroke")
    if stroke == "up":
        props.append("su")
    elif stroke == "down":
        props.append("sd")
    return "{" + " ".join(props) + "}" if props else ""


def _beat_token(beat: dict, percussion: bool, state: dict,
                strings_with_later_notes: Optional[set] = None) -> str:
    parts: list[str] = []
    dur_type = int(beat.get("type") or 4)
    if dur_type != state["last_duration"]:
        parts.append(f":{dur_type}")
        state["last_duration"] = dur_type
    notes = [n for n in beat.get("notes") or [] if isinstance(n, dict)]
    if _beat_is_rest(beat):
        content = "r"
    else:
        later = strings_with_later_notes or set()
        tokens: list[str] = []
        for n in notes:
            if n.get("rest"):
                continue
            s = int(n.get("string") or 1)
            tokens.append(
                _note_token(n, beat, percussion, s in later))
        content = tokens[0] if len(tokens) == 1 else "(" + " ".join(tokens) + ")"
    parts.append(content)
    props = _beat_props(beat)
    if props:
        parts.append(props)
    return " ".join(parts)


def _voice_has_content(voice: dict) -> bool:
    for beat in voice.get("beats") or []:
        if not _beat_is_rest(beat):
            return True
    return False


def _tempo_by_measure(track_json: dict) -> dict[int, dict]:
    tempos = (track_json.get("automations") or {}).get("tempo") or []
    out: dict[int, dict] = {}
    for t in tempos:
        if isinstance(t, dict) and t.get("bpm"):
            out.setdefault(int(t.get("measure") or 0), t)
    return out


def _measure_ticks(measure: dict) -> int:
    sig = measure.get("signature") or (4, 4)
    try:
        num, den = int(sig[0]), int(sig[1])
    except (TypeError, ValueError, IndexError):
        num, den = 4, 4
    if num <= 0 or den <= 0:
        num, den = 4, 4
    return int(num * 4 * 960 / den)


def _voice_runs(measures: list) -> list[list[tuple[int, dict, dict]]]:
    """Group measures' voices into voice runs: [(measureIndex, measure, voice)].

    Runs without any content are dropped, but never all of them: a track whose
    JSON is entirely rests still emits one run of rest bars so every track keeps
    the same bar count (alphaTab requires aligned per-track bar sequences).
    """
    max_voices = max((len(m.get("voices") or []) for m in measures), default=0)
    runs: list[list[tuple[int, dict, dict]]] = []
    for vi in range(max_voices):
        run: list[tuple[int, dict, dict]] = []
        for i, m in enumerate(measures):
            voices = [v for v in (m.get("voices") or []) if isinstance(v, dict)]
            voice = voices[vi] if vi < len(voices) else {"beats": []}
            run.append((i, m, voice))
        runs.append(run)
    if len(runs) > 1:
        # Drop secondary runs without any content.
        runs = [r for r in runs if any(_voice_has_content(v) for _, _, v in r)]
    if not runs:  # whole track is rests: emit the first voice as rest bars
        runs = [[(i, m, {"beats": []}) for i, m in enumerate(measures)]]
    return runs


def track_jsons_to_alphatex(meta: Optional[dict], track_jsons: Iterable[Any]) -> str:
    """Convert Songsterr meta + per-track JSON documents into one alphaTex doc.

    `track_jsons` are the CDN track JSONs, one per track, in track-index order.
    Master-bar metadata (time/key signatures, sections, tempo changes) is taken
    from the first track's first voice and emitted once; all other voices and
    tracks emit beats only. The first track's `automations.tempo[0]` (if at
    measure 0) becomes the score-level initial tempo.
    """
    meta = meta or {}
    lines: list[str] = []
    title = str(meta.get("title") or "Untitled")
    artist = str(meta.get("artist") or "")
    lines.append(f"\\title {_tex_str(title)}")
    if artist:
        lines.append(f"\\artist {_tex_str(artist)}")

    # Master-bar state shared across tracks.
    sig_state: Optional[tuple] = None
    key_state: Optional[str] = None
    tempo_state: dict[int, dict] = {}

    first_track = True
    for track in track_jsons:
        if not isinstance(track, dict):
            continue
        name = str(track.get("name") or "").strip()
        instrument_id = track.get("instrumentId")
        percussion = instrument_id == DRUM_INSTRUMENT_ID
        props: list[str] = []
        if percussion:
            props.append("instrument percussion")
        elif instrument_id is not None:
            try:
                props.append(f"instrument {int(instrument_id)}")
            except (TypeError, ValueError):
                pass
        track_tag = "\\track"
        if name:
            track_tag += f" {_tex_str(name)}"
        if props:
            track_tag += " { " + " ".join(props) + " }"
        lines.append(track_tag)

        if not percussion and isinstance(track.get("tuning"), list) and track["tuning"]:
            names: list[str] = []
            ok = True
            for midi in track["tuning"]:
                try:
                    names.append(_midi_to_note(midi))
                except (TypeError, ValueError, IndexError):
                    ok = False
                    break
            if ok and names:
                # alphaTab 1.9: multi-arg metadata must be parenthesized —
                # bare `\tuning E4 B3 ...` raises severity-1
                # "Metadata arguments should be wrapped into parenthesis."
                lines.append("\\tuning (" + " ".join(names) + ")")

        tempo_by_measure = _tempo_by_measure(track)
        if first_track:
            initial = tempo_by_measure.get(0)
            if initial:
                lines.append(f"\\tempo {int(initial['bpm'])}")
            tempo_state = tempo_by_measure

        measures = [m for m in (track.get("measures") or []) if isinstance(m, dict)]
        for vi, run in enumerate(_voice_runs(measures)):
            if vi > 0:
                lines.append("\\voice")
            # Duration changes are sticky within a voice run only.
            beat_state: dict[str, Optional[int]] = {"last_duration": None}
            for measure_index, measure, voice in run:
                tags: list[str] = []
                if first_track and vi == 0:
                    sig = measure.get("signature")
                    if sig and len(sig) == 2 and tuple(sig) != sig_state:
                        tags.append(f"\\ts ({int(sig[0])} {int(sig[1])})")
                        sig_state = tuple(sig)
                    key = measure.get("keySignature")
                    if isinstance(key, dict):
                        key_name = _key_signature_name(
                            key.get("accidentalCount"), key.get("mode"))
                        if key_name and key_name != key_state:
                            tags.append(f"\\ks {key_name}")
                            key_state = key_name
                    tempo = tempo_state.get(measure_index)
                    if tempo is not None:
                        bpm = int(tempo.get("bpm") or 120)
                        pos = float(tempo.get("position") or 0)
                        if pos:
                            ticks = _measure_ticks(measure)
                            ratio = max(0.0, min(0.999, pos / ticks if ticks else 0))
                            tags.append(f"\\tempo {bpm} {ratio:.6g}")
                        else:
                            tags.append(f"\\tempo {bpm}")
                    marker = measure.get("marker")
                    if isinstance(marker, dict) and marker.get("text"):
                        tags.append(f"\\section {_tex_str(str(marker['text']))}")

                beats = [b for b in (voice.get("beats") or []) if isinstance(b, dict)]
                # Strings that have a note in a later beat of this voice —
                # a hammer/pull origin ({h}) needs one to slur onto.
                strings_with_later: set = set()
                strings_with_later_by_beat: list[set] = []
                for b in reversed(beats):
                    strings_with_later_by_beat.append(set(strings_with_later))
                    for n in (b.get("notes") or []):
                        if isinstance(n, dict) and not n.get("rest"):
                            strings_with_later.add(int(n.get("string") or 1))
                strings_with_later_by_beat.reverse()
                tokens = [
                    _beat_token(b, percussion, beat_state, strings_with_later_by_beat[i])
                    for i, b in enumerate(beats)
                ]
                if not tokens:  # empty voice run slot: whole rest keeps the bar
                    tokens = [":1 r"]
                    beat_state["last_duration"] = 1
                lines.append(" ".join(tags + tokens) + " |")
        first_track = False
    return "\n".join(lines)

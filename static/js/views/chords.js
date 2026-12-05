// Chords & lyrics card — Songsterr ChordPro sheet rendered next to the player.
//
// Mounted by the parent (player.js) — this module owns nothing globally:
//   import { renderChordsCard, chordsAvailable } from './views/chords.js';
//   if (chordsAvailable(song)) await renderChordsCard(hostEl, song);
//
// Handles the ChordPro subset Songsterr ships: {title}/{subtitle}/{tuning},
// {section: X}, {soc}/{eoc}, {c: comment}, chord-over-lyric lines ([Am]text)
// and chords-only lines ([Bm] [Gmaj7] ...). Inline styles only on purpose —
// the card is self-contained and must not touch style.css.
import { api } from '../api.js';

export function chordsAvailable(song) {
  return !!(song && song.tabSource && song.tabSource.type === 'songsterr'
    && song.tabSource.songId != null);
}

// ---------- tiny DOM helpers (inline styles only) ----------
const C = {
  card: 'background:var(--bg2,#161a23);border:1px solid var(--line,#2a2f3a);border-radius:var(--radius,10px);color:var(--text,#e8eaf0);display:flex;flex-direction:column;overflow:hidden',
  note: 'color:var(--dim,#8a93a6);font-size:13px;padding:12px 4px',
};

function el(tag, style, text) {
  const n = document.createElement(tag);
  if (style) n.style.cssText = style;
  if (text != null) n.textContent = text;
  return n;
}

function badge(name) {
  return el('span', 'display:inline-block;border:1px solid var(--line,#323849);background:var(--bg3,#1d2230);border-radius:6px;padding:1px 7px;margin:2px;font:11px/1.6 monospace;color:var(--blue,#8b96ff);white-space:nowrap', name);
}

function quietNote(msg) {
  return el('div', C.note, msg);
}

function errorNote(err, retry) {
  const row = el('div', C.note + ';display:flex;align-items:center;gap:10px');
  row.appendChild(el('span', 'color:var(--red,#e0566b)', `Chords failed to load: ${err && err.message ? err.message : 'unknown error'}`));
  const btn = el('button', 'background:var(--bg3,#1d2230);color:var(--text,#e8eaf0);border:1px solid var(--line,#323849);border-radius:6px;padding:2px 10px;cursor:pointer;font-size:12px', 'Retry');
  btn.addEventListener('click', retry);
  row.appendChild(btn);
  return row;
}

// ---------- ChordPro parsing ----------
function splitChordLine(line) {
  // "[Bm]I can't reme[Gmaj7]mber" -> { lyric: "I can't remember", chords: [{name,col}] }
  const chords = [];
  let lyric = '';
  let m; let last = 0;
  const re = /\[([^\[\]]+)\]/g;
  while ((m = re.exec(line))) {
    lyric += line.slice(last, m.index);
    chords.push({ name: m[1].trim(), col: lyric.length });
    last = re.lastIndex;
  }
  lyric += line.slice(last);
  return { lyric, chords };
}

function buildChordLine(chords) {
  // chord names positioned over the columns where they occur in the lyric
  let s = ''; let prev = 0;
  for (const c of chords) {
    const col = Math.max(c.col, prev);
    if (col > s.length) s += ' '.repeat(col - s.length);
    s += c.name;
    prev = col + c.name.length;
  }
  return s;
}

export function parseChordPro(text) {
  const meta = { title: null, subtitle: null, tuning: null };
  const sections = [];
  let cur = null;
  const newSection = (label = null) => { cur = { label, blocks: [] }; sections.push(cur); };
  newSection();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    const d = /^\{([a-zA-Z_][\w-]*)?(?::\s*)?(.*?)\}\s*$/.exec(line.trim());
    if (d) {
      const key = (d[1] || '').toLowerCase();
      const arg = d[2] || '';
      if (key === 'title') meta.title = arg;
      else if (key === 'subtitle') meta.subtitle = arg;
      else if (key === 'tuning') meta.tuning = arg;
      else if (key === 'section') newSection(arg);
      else if (key === 'soc') { if (cur.blocks.length || cur.label) newSection(); }
      else if (key === 'eoc') { if (cur.blocks.length) newSection(); }
      else if (key === 'c' || key === 'comment') cur.blocks.push({ type: 'comment', text: arg });
      continue; // unknown directives are ignored
    }
    if (!line.trim()) {
      if (cur.blocks.length) cur.blocks.push({ type: 'blank' });
      continue;
    }
    if (line.includes('[')) {
      const { lyric, chords } = splitChordLine(line);
      if (!lyric.trim()) cur.blocks.push({ type: 'chords', names: chords.map(c => c.name) });
      else cur.blocks.push({ type: 'pair', lyric, chordLine: buildChordLine(chords) });
    } else {
      cur.blocks.push({ type: 'lyric', text: line.trim() });
    }
  }
  while (sections.length && !sections[sections.length - 1].blocks.length
         && !sections[sections.length - 1].label) sections.pop();
  return { meta, sections };
}

// ---------- rendering ----------
const MONO = '"ui-monospace", SFMono-Regular, Menlo, Consolas, monospace';

function renderBlock(parent, b) {
  if (b.type === 'pair') {
    const pre = el('pre', 'margin:4px 0;font-family:' + MONO + ';font-size:12.5px;line-height:1.55;white-space:pre;overflow-x:auto', b.chordLine + '\n' + b.lyric);
    parent.appendChild(pre);
  } else if (b.type === 'chords') {
    const row = el('div', 'margin:4px 0');
    for (const n of b.names) row.appendChild(badge(n));
    parent.appendChild(row);
  } else if (b.type === 'lyric') {
    parent.appendChild(el('div', 'margin:4px 0;font-family:' + MONO + ';font-size:12.5px;line-height:1.55', b.text));
  } else if (b.type === 'comment') {
    parent.appendChild(el('div', 'margin:4px 0;font-size:11.5px;font-style:italic;color:var(--dim,#8a93a6)', b.text));
  } else if (b.type === 'blank') {
    parent.appendChild(el('div', 'height:8px'));
  }
}

function buildCard(data, parsed) {
  const card = el('div', C.card);
  const title = data.title || parsed.meta.title || '';
  const artist = data.artist || parsed.meta.subtitle || '';

  // header: title/artist + tuning
  const head = el('div', 'padding:9px 12px;border-bottom:1px solid var(--line,#2a2f3a);display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap');
  const hwrap = el('div');
  hwrap.appendChild(el('strong', 'font-size:14.5px', title || 'Chords'));
  if (artist) hwrap.appendChild(el('span', 'color:var(--dim,#8a93a6);font-size:12.5px;margin-left:8px', artist));
  head.appendChild(hwrap);
  if (parsed.meta.tuning) head.appendChild(el('span', 'font-family:' + MONO + ';font-size:11px;color:var(--dim,#8a93a6);border:1px solid var(--line,#323849);border-radius:6px;padding:1px 7px', parsed.meta.tuning));
  card.appendChild(head);

  const body = el('div', 'padding:10px 12px;overflow-y:auto;max-height:55vh;scrollbar-width:thin');
  card.appendChild(body);

  // every distinct chord used, as badges up top
  const used = new Set();
  for (const s of parsed.sections) for (const b of s.blocks) {
    if (b.type === 'chords') b.names.forEach(n => used.add(n));
    if (b.type === 'pair') b.chordLine.split(/\s+/).forEach(n => n && used.add(n));
  }
  if (used.size) {
    const row = el('div', 'display:flex;flex-wrap:wrap;margin:0 0 8px -2px;align-items:center');
    row.appendChild(el('span', 'color:var(--dim,#8a93a6);font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;margin-right:6px', 'chords'));
    for (const n of [...used].sort()) row.appendChild(badge(n));
    body.appendChild(row);
  }

  for (const s of parsed.sections) {
    if (!s.blocks.length) continue;
    const sec = el('div', 'margin:0 0 10px');
    if (s.label) sec.appendChild(el('div', 'color:var(--dim,#8a93a6);font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;border-bottom:1px solid var(--line,#2a2f3a);padding-bottom:2px;margin:8px 0 4px', s.label));
    for (const b of s.blocks) renderBlock(sec, b);
    body.appendChild(sec);
  }
  return card;
}

/**
 * Render the chords & lyrics card for `song` into `host` (replacing its content).
 * Resolves when the card (or the fallback note) is on screen — never rejects.
 */
export async function renderChordsCard(host, song) {
  host.textContent = '';
  if (!chordsAvailable(song)) {
    host.appendChild(quietNote('no chords sheet for this song'));
    return;
  }
  const loading = quietNote('Loading chords…');
  host.appendChild(loading);
  let data;
  try {
    data = await api(`/api/songsterr/chords/${encodeURIComponent(song.tabSource.songId)}`);
  } catch (e) {
    if (/\(404\)\s*$/.test(String(e && e.message))) {
      loading.remove();
      host.appendChild(quietNote('no chords sheet for this song'));
      return;
    }
    host.replaceChild(errorNote(e, () => renderChordsCard(host, song)), loading);
    return;
  }
  loading.remove();
  const parsed = parseChordPro(data && data.chordpro);
  if (!parsed.sections.some(s => s.blocks.length)) {
    host.appendChild(quietNote('no chords sheet for this song'));
    return;
  }
  host.appendChild(buildCard(data, parsed));
}

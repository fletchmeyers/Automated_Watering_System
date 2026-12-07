// ── Uploads: plot your own CSV, text or JSON files in the analysis panel ─────
// The Analysis card has two tabs. Garden plots the Pi's readings; Uploads
// plots files picked from this device (a rocket's flight log, say). The two
// never mix: each tab keeps its own picked fields, and switching swaps them,
// so the same modes, axes, colors, smoothing and Download work on whichever
// tab is showing (analysis.js asks `analysisTab` in the few places where an
// uploaded field differs from a node's).
//
// A file is read in this browser only (nothing goes to the Pi) and kept in
// this browser's IndexedDB, so it's still here after a reload. How to read
// it is its "format": the separator, which line is the header, which column
// is the x axis and what it counts, each column's label and unit, what to do
// when the time jumps back to the start, and whether to mark flight events.
// The format is guessed, shown with a preview to correct, remembered for
// files with the same columns, and can be saved as a small format file to
// upload with later files so they need no questions.
//
// Each file gets its own row in the field picker, tinted in its own color,
// the way a node does on the Garden tab; a file whose time restarts can be
// split into runs (several flights in one file), each its own row.

const UPLOAD_TAB_KEY = 'gardenAnalysisTab';
const UPLOAD_FORMATS_KEY = 'gardenUploadFormats';     // signature -> format
const UPLOAD_SELECTED_KEY = 'gardenUploadSelected';   // the Uploads tab's picked fields
const UPLOAD_DB_NAME = 'garden-uploads';
const UPLOAD_COLORS = ['#ffa657', '#79c0ff', '#d2a8ff', '#f2cc60', '#ff7b72', '#56d4dd', '#7ee787', '#e6edf3'];

// Drawing more points than this per line makes the plot slow (rocket logs
// run to hundreds of thousands); more are thinned for drawing only, keeping
// each stretch's highest and lowest reading so peaks survive. Zooming in
// redraws the visible stretch at full detail. Smoothing, trends, rates,
// statistics and downloads always use every reading.
const DRAW_MAX_POINTS = 6000;
const PREVIEW_MAX_POINTS = 1500;

let uploadRecords = [];   // as kept in IndexedDB: { id, name, size, text, format, events, colorIndex, added }
let uploadSets = [];      // read from the records: one per run of each file
let uploadStorageOk = true;
let uploadView = null;    // the zoomed x range of the Uploads plot, or null for all of it
let uploadThinned = false;
let uploadPick = null;    // { setKey, row } while "Pick on plot" waits for a click

const BROWSER_ZONE = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { return 'UTC'; }
})();

function uploadEsc(s) { return escapeText(s == null ? '' : s); }

// ── Reading text files ────────────────────────────────────────────────────────

const DELIMITERS = [
  { value: ',', name: 'commas' }, { value: '\t', name: 'tabs' }, { value: ';', name: 'semicolons' },
  { value: ' ', name: 'spaces' }, { value: '|', name: 'bars ( | )' },
];
const NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const NUM_UNIT_RE = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*[a-zA-Z°%µ/²³]{1,6}$/;
const BLANK_RE = /^(?:|nan|null|none|n\/a|na|-|—|inf|-inf|\+inf)$/i;
const COMMENT_RE = /^\s*(?:#|\/\/|%)/;
const FORMAT_LINE_RE = /^\s*#\s*garden-upload-format:?\s*(\{.*\})\s*$/;

function isCommentLine(line) { return COMMENT_RE.test(line); }
function stripComment(line) { return line.replace(/^\s*(?:#|\/\/|%)\s*/, ''); }

// A line split at the separator, except inside brackets or quotes:
// "(1.2 3.4 5.6)" stays one token even when spaces separate the columns.
function splitTokens(line, delim) {
  const out = [];
  let cur = '', depth = 0, quote = false;
  const spaces = delim === ' ';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '"') { if (line[i + 1] === '"') { cur += c; i++; } else quote = false; } else cur += c;
      continue;
    }
    if (c === '"' && !cur.trim()) { quote = true; cur = ''; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if ((c === ')' || c === ']' || c === '}') && depth > 0) depth--;
    if (depth === 0 && (spaces ? (c === ' ' || c === '\t') : c === delim)) {
      if (spaces) { if (cur) out.push(cur); } else out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  if (spaces) { if (cur) out.push(cur); } else out.push(cur.trim());
  return out;
}

function isGroupToken(t) { return /^[([{].*[)\]}]$/.test(t.trim()); }
function groupItems(t, decimalComma) {
  const inner = t.trim().slice(1, -1);
  return inner.split(decimalComma ? /[\s;]+/ : /[\s,;]+/).filter(Boolean);
}

function parseNum(tok, decimalComma) {
  if (tok == null) return NaN;
  if (typeof tok === 'number') return tok;
  if (typeof tok === 'boolean') return tok ? 1 : 0;
  let t = String(tok).trim();
  if (decimalComma) t = t.replace(',', '.');
  if (NUM_RE.test(t)) return Number(t);
  const m = NUM_UNIT_RE.exec(t);
  if (m) return Number(m[1]);
  if (/^true$/i.test(t)) return 1;
  if (/^false$/i.test(t)) return 0;
  return NaN;
}

function tokenClass(tok, decimalComma) {
  const t = String(tok).trim();
  if (BLANK_RE.test(t)) return 'blank';
  if (isGroupToken(t)) return groupItems(t, decimalComma).every(x => !Number.isNaN(parseNum(x, decimalComma))) ? 'num' : 'text';
  if (!Number.isNaN(parseNum(t, decimalComma))) return 'num';
  if (parseDateParts(t)) return 'date';
  return 'text';
}

function isDataLine(line, delim, decimalComma) {
  if (!line.trim() || isCommentLine(line)) return false;
  const classes = splitTokens(line, delim).map(t => tokenClass(t, decimalComma)).filter(c => c !== 'blank');
  return classes.length > 0 && classes.filter(c => c !== 'text').length / classes.length >= 0.5;
}

function modeOf(values) {
  const counts = new Map();
  let best = values[0], bestN = 0;
  for (const v of values) {
    const n = (counts.get(v) || 0) + 1;
    counts.set(v, n);
    if (n > bestN) { best = v; bestN = n; }
  }
  return best;
}

function detectDelimiter(lines) {
  const sample = lines.filter(l => l.trim() && !isCommentLine(l)).slice(0, 80);
  let best = ' ', bestScore = -Infinity;
  for (const { value } of DELIMITERS) {
    const counts = sample.map(l => splitTokens(l, value).length);
    const mode = modeOf(counts);
    if (!(mode >= 2)) continue;
    const share = counts.filter(c => c === mode).length / counts.length;
    const score = share * 10 + Math.min(mode, 50) / 50 - (value === ' ' ? 0.5 : 0);
    if (score > bestScore) { bestScore = score; best = value; }
  }
  return best;
}

const AXIS_NAMES = { 2: ['1', '2'], 3: ['x', 'y', 'z'] };
function groupNames(base, size, header) {
  const m = /^(.*?)[\s_]*[([{]([^)\]}]*)[)\]}]\s*$/.exec(header || '');
  if (m) {
    const items = m[2].split(/[\s,;]+/).filter(Boolean);
    if (items.length === size) return items.map(it => `${m[1] || base}.${it}`);
  }
  const axes = AXIS_NAMES[size] || Array.from({ length: size }, (_, k) => String(k + 1));
  return axes.map(a => `${header || base}.${a}`);
}

// A space-separated "2026-12-06 14:03:22" is two tokens: put them back together.
const DATE_ONLY_RE = /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$|^\d{1,2}\/\d{1,2}\/\d{4}$/;
const TIME_ONLY_RE = /^\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?$/;
function mergeDateTokens(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    if (DATE_ONLY_RE.test(tokens[i]) && TIME_ONLY_RE.test(tokens[i + 1] || '')) { out.push(`${tokens[i]} ${tokens[i + 1]}`); i++; }
    else out.push(tokens[i]);
  }
  return out;
}

// How a text file is laid out: separator, header, where the data starts,
// and its columns (bracketed groups split into one column each).
function layoutText(text, fmt) {
  const lines = text.split(/\r\n|\n|\r/);
  let embedded = null;
  for (const l of lines.slice(0, 50)) {
    const m = FORMAT_LINE_RE.exec(l);
    if (m) { try { embedded = JSON.parse(m[1]); } catch (e) { /* not ours after all */ } }
  }
  const delimiter = fmt.delimiter && fmt.delimiter !== 'auto' ? fmt.delimiter : detectDelimiter(lines);
  const dc = !!fmt.decimalComma && delimiter !== ',';
  const data = i => isDataLine(lines[i], delimiter, dc);
  const nextData = (from, n) => {
    const found = [];
    for (let i = from; i < lines.length && found.length < n; i++) if (lines[i].trim() && !isCommentLine(lines[i])) found.push(i);
    return found;
  };

  let dataStart = -1;
  const scan = Math.min(lines.length, 5000);
  for (let i = 0; i < scan && dataStart < 0; i++) {
    if (!data(i)) continue;
    const next = nextData(i + 1, 2);
    if (next.every(data)) dataStart = i;
  }

  let headerIdx = -1, unitsIdx = -1;
  if (fmt.headerLine === 'auto' || fmt.headerLine == null) {
    let j = dataStart - 1;
    while (j >= 0 && !lines[j].trim()) j--;
    if (j >= 0 && !FORMAT_LINE_RE.test(lines[j])) {
      const unitish = splitTokens(stripComment(lines[j]), delimiter)
        .every(t => /^[[(]?[a-zA-Z°%µ/²³*^·.\-0-9]{0,8}[\])]?$/.test(t) && !NUM_RE.test(t));
      let k = j - 1;
      while (k >= 0 && !lines[k].trim()) k--;
      const sameCount = k >= 0 && splitTokens(stripComment(lines[k]), delimiter).length === splitTokens(stripComment(lines[j]), delimiter).length;
      if (unitish && sameCount && !isCommentLine(lines[j]) && /[a-zA-Z]/.test(lines[j]) && splitTokens(lines[j], delimiter).some(t => /[[(]|^(m|s|ms|g|v|a|ft|pa|hpa|deg|°c|°f|%)$/i.test(t))) {
        unitsIdx = j; headerIdx = k;
      } else {
        headerIdx = j;
      }
    }
  } else if (Number(fmt.headerLine) > 0) {
    headerIdx = Math.min(lines.length - 1, Number(fmt.headerLine) - 1);
    dataStart = -1;
    for (let i = headerIdx + 1; i < lines.length && dataStart < 0; i++) if (data(i)) dataStart = i;
  }
  if (dataStart < 0) dataStart = lines.length;

  // The usual row: its token count, its bracketed groups, its date+time pairs
  const sampleRows = [];
  for (let i = dataStart; i < lines.length && sampleRows.length < 60; i++) {
    if (lines[i].trim() && !isCommentLine(lines[i])) sampleRows.push(mergeDateTokens(splitTokens(lines[i], delimiter)));
  }
  const width = sampleRows.length ? modeOf(sampleRows.map(r => r.length)) : 0;
  const template = sampleRows.find(r => r.length === width) || [];
  const splitGroups = fmt.splitGroups !== false;
  const groupSizes = template.map(t => (splitGroups && isGroupToken(t) ? Math.max(1, groupItems(t, dc).length) : 1));

  let header = [];
  if (headerIdx >= 0) {
    header = splitTokens(stripComment(lines[headerIdx]), delimiter);
    if (delimiter === ' ' && header.length !== width) {
      // "Alt (m)" split at its space: join each bracket back onto the name before it
      const merged = [];
      for (const t of header) {
        if (merged.length && isGroupToken(t)) merged[merged.length - 1] += ` ${t}`;
        else merged.push(t);
      }
      if (merged.length === width) header = merged;
    }
  }
  const units = unitsIdx >= 0 ? splitTokens(lines[unitsIdx], delimiter) : [];
  const total = groupSizes.reduce((a, b) => a + b, 0);
  let names = [];
  if (header.length === groupSizes.length) {
    groupSizes.forEach((size, j) => {
      const h = header[j] || `col ${j + 1}`;
      const withUnit = units[j] ? `${h} (${units[j].replace(/^[[(]|[\])]$/g, '')})` : h;
      if (size > 1) names.push(...groupNames(h, size, withUnit));
      else names.push(withUnit);
    });
  } else {
    names = Array.from({ length: total }, (_, k) => header[k] || `col ${k + 1}`);
  }
  const seen = new Map();
  names = names.map(n => {
    const c = (seen.get(n) || 0) + 1;
    seen.set(n, c);
    return c > 1 ? `${n} ${c}` : n;
  });
  return { lines, delimiter, decimalComma: dc, headerIdx, unitsIdx, dataStart, groupSizes, width, names, embedded, splitGroups };
}

// Every row of a text file into columns: numbers for numeric columns
// (NaN where a reading is missing), strings for dates and text.
function readTextTable(text, fmt) {
  const lay = layoutText(text, fmt);
  const { lines, delimiter, decimalComma: dc, dataStart, groupSizes, names } = lay;
  const total = names.length;
  const raw = names.map(() => []);
  const lineNos = [];
  let oddRows = 0;
  for (let i = dataStart; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || isCommentLine(line)) continue;
    const tokens = mergeDateTokens(splitTokens(line, delimiter));
    if (tokens.length !== groupSizes.length) oddRows++;
    let k = 0;
    for (let j = 0; j < tokens.length && k < total; j++) {
      const size = groupSizes[j] || 1;
      if (size > 1) {
        const items = isGroupToken(tokens[j]) ? groupItems(tokens[j], dc) : [tokens[j]];
        for (let q = 0; q < size && k < total; q++, k++) raw[k].push(items[q] ?? '');
      } else {
        raw[k].push(tokens[j]);
        k++;
      }
    }
    for (; k < total; k++) raw[k].push('');
    lineNos.push(i + 1);
  }
  return { source: 'text', layout: lay, oddRows, lineNos, ...typedColumns(names, raw, dc) };
}

// Each column's kind (num, date or text) from what's in it, and numeric
// columns as numbers.
function typedColumns(names, raw, decimalComma) {
  const kinds = [], cols = [];
  raw.forEach(values => {
    const counts = { num: 0, date: 0, text: 0 };
    const step = Math.max(1, Math.floor(values.length / 400));
    for (let i = 0; i < values.length; i += step) {
      const c = typeof values[i] === 'number' ? 'num' : tokenClass(values[i], decimalComma);
      if (c !== 'blank') counts[c]++;
    }
    const filled = counts.num + counts.date + counts.text;
    const kind = !filled ? 'num' : counts.num / filled >= 0.8 ? 'num' : counts.date / filled >= 0.8 ? 'date' : 'text';
    kinds.push(kind);
    cols.push(kind === 'num' ? values.map(v => parseNum(v, decimalComma)) : values.map(v => (v == null ? '' : String(v))));
  });
  return { names, kinds, cols, rowCount: raw[0] ? raw[0].length : 0 };
}

// ── Reading JSON ──────────────────────────────────────────────────────────────

function flattenRecord(obj, prefix, out) {
  for (const [k, v] of Object.entries(obj)) {
    const name = prefix ? `${prefix}.${k}` : k;
    if (Array.isArray(v) && v.every(x => typeof x === 'number' || x == null)) {
      const axes = AXIS_NAMES[v.length] || v.map((_, i) => String(i + 1));
      v.forEach((x, i) => { out[`${name}.${axes[i]}`] = x; });
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      flattenRecord(v, name, out);
    } else {
      out[name] = v;
    }
  }
  return out;
}

function findRecords(data, depth = 0) {
  if (Array.isArray(data) && data.length && data.every(r => r && typeof r === 'object' && !Array.isArray(r))) return data;
  if (Array.isArray(data) && data.length && data.every(r => Array.isArray(r))) {
    return data.map(r => Object.fromEntries(r.map((v, i) => [`col ${i + 1}`, v])));
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const arrays = Object.entries(data).filter(([, v]) => Array.isArray(v) && v.length && v.every(x => x == null || typeof x !== 'object'));
    if (arrays.length >= 2 && arrays.every(([, v]) => v.length === arrays[0][1].length)) {
      return arrays[0][1].map((_, i) => Object.fromEntries(arrays.map(([k, v]) => [k, v[i]])));
    }
    if (depth < 3) {
      for (const v of Object.values(data)) {
        const found = findRecords(v, depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

function parseJsonText(text) {
  try { return JSON.parse(text); } catch (e) { /* maybe one JSON object per line */ }
  const rows = [];
  for (const line of text.split(/\r\n|\n|\r/)) {
    const t = line.trim();
    if (!t) continue;
    try { rows.push(JSON.parse(t)); } catch (e) { /* a broken line: skip it */ }
  }
  if (!rows.length) throw new Error("this doesn't read as JSON");
  return rows;
}

function isFormatFile(data) { return !!(data && typeof data === 'object' && data.garden_upload_format); }

// Our own download (Garden or Uploads tab): fields of [time, value] pairs.
function isOwnExport(data) {
  return !!(data && Array.isArray(data.fields) && data.fields.length && data.fields.every(f => Array.isArray(f.readings)));
}

function readJsonTable(text) {
  const data = parseJsonText(text);
  if (isOwnExport(data)) {
    const xName = data.x && data.x.title ? data.x.title : `time (Pi${data.utc_offset ? `, ${data.utc_offset}` : ''})`;
    const names = [xName], rows = new Map();
    data.fields.forEach((f, i) => {
      const unit = f.unit && !String(f.label).includes(`(${f.unit})`) ? ` (${f.unit})` : '';
      names.push(`${f.label}${unit}${f.node_name ? ` · ${f.node_name}` : f.file ? ` · ${f.file}` : ''}`);
      for (const [x, v] of f.readings) {
        if (!rows.has(x)) rows.set(x, new Array(data.fields.length).fill(null));
        rows.get(x)[i] = v;
      }
    });
    const xsSorted = [...rows.keys()].sort((a, b) => (typeof a === 'number' ? a - b : String(a).localeCompare(String(b))));
    const raw = names.map(() => []);
    for (const x of xsSorted) {
      raw[0].push(typeof x === 'string' ? x.replace('T', ' ') : x);
      rows.get(x).forEach((v, i) => raw[i + 1].push(v == null ? '' : v));
    }
    const table = { source: 'json', ownExport: data, layout: {}, ...typedColumns(names, raw, false) };
    return table;
  }
  if (isFormatFile(data)) return { source: 'format', formatFile: data };
  const records = findRecords(data);
  if (!records) throw new Error("couldn't find a list of readings in this JSON");
  const flat = records.map(r => flattenRecord(r, '', {}));
  const names = [];
  const seen = new Set();
  for (const r of flat) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); names.push(k); }
  const raw = names.map(n => flat.map(r => (r[n] == null ? '' : r[n])));
  return { source: 'json', layout: {}, ...typedColumns(names, raw, false) };
}

function readTable(rec) {
  const looksJson = /\.(json|ndjson|jsonl)$/i.test(rec.name) || /^\s*[[{]/.test(rec.text.slice(0, 200));
  if (looksJson) {
    try { return readJsonTable(rec.text); } catch (e) { if (/\.(json|ndjson|jsonl)$/i.test(rec.name)) throw e; }
  }
  return readTextTable(rec.text, rec.format || {});
}

// ── Dates and time zones ──────────────────────────────────────────────────────

const ISO_RE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s_]+(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?$/i;
const US_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[\s,T]+(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?\s*(AM|PM)?)?$/i;
const TOD_RE = /^(\d{1,2}):(\d{2}):(\d{2})(?:[.,](\d+))?$/;

function fraction(digits) { return digits ? Number(`0.${digits}`) * 1000 : 0; }

function parseDateParts(s) {
  const t = String(s).trim();
  let m = ISO_RE.exec(t);
  if (m) {
    let off = null;
    if (m[8]) off = /^(z|utc|gmt)$/i.test(m[8]) ? 0 : (m[8][0] === '-' ? -1 : 1) * (Number(m[8].slice(1, 3)) * 60 + Number(m[8].slice(-2)));
    return { y: +m[1], mo: +m[2], d: +m[3], h: +(m[4] || 0), mi: +(m[5] || 0), s: +(m[6] || 0), ms: fraction(m[7]), off };
  }
  m = US_RE.exec(t);
  if (m) {
    let h = +(m[4] || 0);
    if (m[8]) h = (h % 12) + (/pm/i.test(m[8]) ? 12 : 0);
    return { y: +m[3], mo: +m[1], d: +m[2], h, mi: +(m[5] || 0), s: +(m[6] || 0), ms: fraction(m[7]), off: null };
  }
  m = TOD_RE.exec(t);
  if (m) return { tod: +m[1] * 3600 + +m[2] * 60 + +m[3] + fraction(m[4]) / 1000 };
  return null;
}

const zoneFormatters = new Map();
const zoneOffsetCache = new Map();
// Minutes the zone is ahead of UTC at that moment.
function zoneOffsetMin(zone, utcMs) {
  const fixed = /^UTC([+-])(\d{2}):(\d{2})$/.exec(zone || '');
  if (fixed) return (fixed[1] === '-' ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3]));
  if (!zone || zone === 'UTC') return 0;
  const key = `${zone}|${Math.floor(utcMs / 3600000)}`;
  if (zoneOffsetCache.has(key)) return zoneOffsetCache.get(key);
  let f = zoneFormatters.get(zone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (e) { f = null; }
    zoneFormatters.set(zone, f);
  }
  let off = 0;
  if (f) {
    const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map(x => [x.type, x.value]));
    const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
    off = Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / 60000);
  }
  zoneOffsetCache.set(key, off);
  return off;
}

function partsToMs(p, zone) {
  const naive = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s, p.ms);
  if (p.off != null) return naive - p.off * 60000;
  let ms = naive - zoneOffsetMin(zone, naive) * 60000;
  const again = naive - zoneOffsetMin(zone, ms) * 60000;
  if (again !== ms) ms = again;
  return ms;
}

function offsetLabel(min) {
  const sign = min < 0 ? '-' : '+', a = Math.abs(min);
  return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

// The Pi's offset from UTC: this device's, plus the whole hours the Pi's
// clock is ahead of it (dashboard.js piZoneShiftMs). Downloads say it, so a
// download uploaded again lands at the right moment in any time zone.
function piUtcOffsetLabel() {
  return offsetLabel(-new Date().getTimezoneOffset() + Math.round(piZoneShiftMs() / 60000));
}

// Dates on the Uploads plot are shown in this device's time zone.
function msToUploadDisplay(ms, withMs) {
  const s = msToLocalTsString(ms);
  return withMs ? `${s}.${String(Math.round(((ms % 1000) + 1000) % 1000)).padStart(3, '0')}` : s;
}

function timeZoneList(selected) {
  let zones = [];
  try { zones = Intl.supportedValuesOf('timeZone'); } catch (e) { /* older browser */ }
  const list = ['UTC', ...zones.filter(z => z !== 'UTC')];
  for (const z of [BROWSER_ZONE, selected]) if (z && !list.includes(z)) list.unshift(z);
  return list;
}

// ── Formats ───────────────────────────────────────────────────────────────────

const X_UNITS = { s: 1, ms: 1e-3, us: 1e-6, min: 60, h: 3600 };
const X_UNIT_NAMES = { s: 'seconds', ms: 'milliseconds', us: 'microseconds', min: 'minutes', h: 'hours' };
const X_NAME_RE = /^(t|ts|time|timestamp|date|datetime|clock|millis|micros|ms|us|sec|secs|seconds|elapsed|uptime|time[\s_.(-].*|.*[\s_]time)$/i;
const STATE_NAME_RE = /state|phase|mode|event|status|stage|flight/i;

function splitUnit(name) {
  const m = /\(([^()]{1,14})\)/.exec(name);
  if (!m) return { label: name, unit: '' };
  const label = name.replace(m[0], '').replace(/\s+\./g, '.').replace(/\s{2,}/g, ' ').trim();
  return { label: label || name, unit: m[1].trim() };
}

function tableSignature(table) {
  const lay = table.layout || {};
  const delim = table.source === 'text' ? (DELIMITERS.find(d => d.value === lay.delimiter) || { name: '?' }).name : 'json';
  return lay.headerIdx >= 0 || table.source === 'json' ? `${delim}|${table.names.join('|')}` : `${delim}|${table.names.length} columns`;
}

// A first guess at how to read a table: the x axis, each column's use,
// label and unit.
function guessFormat(table, base = {}) {
  const lay = table.layout || {};
  const fmt = {
    v: 1, name: base.name || '',
    delimiter: lay.delimiter || base.delimiter || 'auto',
    headerLine: base.headerLine != null ? base.headerLine : lay.headerIdx >= 0 ? lay.headerIdx + 1 : (table.source === 'text' ? 0 : 'auto'),
    splitGroups: base.splitGroups !== false, decimalComma: !!base.decimalComma,
    columns: {}, x: { column: null, kind: 'row', unit: 's', zone: BROWSER_ZONE, zero: true },
    resets: base.resets || 'split', events: base.events !== false,
  };
  const { names, kinds, cols } = table;
  let xi = names.findIndex((n, i) => kinds[i] === 'date');
  if (xi < 0) xi = names.findIndex((n, i) => kinds[i] === 'num' && X_NAME_RE.test(splitUnit(n).label.trim()));
  if (xi < 0) {
    xi = names.findIndex((n, i) => {
      if (kinds[i] !== 'num') return false;
      const v = cols[i].filter(Number.isFinite);
      if (v.length < 3) return false;
      let up = 0;
      for (let k = 1; k < Math.min(v.length, 500); k++) if (v[k] > v[k - 1]) up++;
      return up / (Math.min(v.length, 500) - 1) > 0.97;
    });
  }
  names.forEach((name, i) => {
    const { label, unit } = splitUnit(name);
    let role = kinds[i] === 'num' ? 'value' : 'skip';
    if (kinds[i] === 'text') {
      const distinct = new Set(cols[i].filter(Boolean)).size;
      if (STATE_NAME_RE.test(name) || (distinct > 0 && distinct <= 30)) role = 'events';
    }
    if (i === xi) role = 'x';
    fmt.columns[name] = { role, label, unit };
  });
  if (xi >= 0) fmt.x = { ...fmt.x, ...guessX(table, xi) };
  // Settings carried over (a format file, or this file's earlier format)
  if (base.columns) {
    for (const [name, c] of Object.entries(base.columns)) if (fmt.columns[name]) fmt.columns[name] = { ...fmt.columns[name], ...c };
  }
  if (base.x && (base.x.column == null || names.includes(base.x.column))) fmt.x = { ...fmt.x, ...base.x };
  for (const [name, c] of Object.entries(fmt.columns)) {
    if (c.role === 'x' && name !== fmt.x.column) c.role = 'value';
  }
  if (fmt.x.column && fmt.columns[fmt.x.column]) fmt.columns[fmt.x.column].role = 'x';
  return fmt;
}

// What an x column holds: dates, Unix time, or time since a start (and in what unit).
function guessX(table, xi) {
  const name = table.names[xi], { unit } = splitUnit(name), lower = name.toLowerCase();
  const x = { column: name };
  if (table.kinds[xi] === 'date') {
    x.kind = 'date';
    const zm = /UTC[+-]\d{2}:\d{2}/.exec(name);
    if (zm) x.zone = zm[0];
    if (table.ownExport && table.ownExport.utc_offset) x.zone = table.ownExport.utc_offset;
    return x;
  }
  const v = table.cols[xi].filter(Number.isFinite);
  const mid = v.length ? Math.abs(v[Math.floor(v.length / 2)]) : 0;
  if (mid > 1e12 && mid < 1e14) return { ...x, kind: 'unix', unit: 'ms' };
  if (mid > 1e9 && mid < 1e11 && !/ms|milli|us|micro/.test(lower)) return { ...x, kind: 'unix', unit: 's' };
  const u = (unit || '').toLowerCase().replace('µ', 'u');
  x.kind = 'elapsed';
  x.unit = X_UNITS[u] ? u : /micro|\bus\b|_us\b/.test(lower) ? 'us' : /milli|\bms\b|_ms\b/.test(lower) ? 'ms' : /\bmin/.test(lower) ? 'min' : 's';
  return x;
}

// The settings that change how the text is split up (rather than what's done with it)
function parseOptions(fmt) {
  const out = {};
  for (const k of ['delimiter', 'headerLine', 'splitGroups', 'decimalComma']) if (fmt && fmt[k] != null) out[k] = fmt[k];
  return out;
}

// A saved format whose columns match this file's, tried on its first lines
function matchingFormat(rec) {
  const sample = rec.text.split(/\r\n|\n|\r/, 400).join('\n');
  const all = rememberedFormats();
  for (const [sig, fmt] of Object.entries(all)) {
    try {
      if (tableSignature(readTable({ ...rec, text: sample, format: parseOptions(fmt) })) === sig) return fmt;
    } catch (e) { /* not this one */ }
  }
  return null;
}

function rememberedFormats() {
  try { return JSON.parse(localStorage.getItem(UPLOAD_FORMATS_KEY)) || {}; } catch (e) { return {}; }
}
function rememberFormat(signature, fmt) {
  const all = rememberedFormats();
  all[signature] = fmt;
  try { localStorage.setItem(UPLOAD_FORMATS_KEY, JSON.stringify(all)); } catch (e) { /* non-fatal */ }
}

// ── Building runs (sets) from a table and its format ─────────────────────────

const TEMP_C_RE = /^(°\s*c|c|deg\s*c|degc|celsius)$/i;
const TEMP_F_RE = /^(°\s*f|f|deg\s*f|degf|fahrenheit)$/i;

function buildSets(rec, table) {
  const fmt = rec.format;
  const n = table.rowCount;
  const xi = fmt.x.column != null ? table.names.indexOf(fmt.x.column) : -1;
  let kind = xi < 0 ? 'row' : fmt.x.kind;
  const xn = new Float64Array(n);
  let subSecond = false;
  if (kind === 'row') {
    for (let i = 0; i < n; i++) xn[i] = i + 1;
  } else if (kind === 'date') {
    const col = table.cols[xi];
    let tods = 0;
    for (let i = 0; i < n; i++) {
      const p = typeof col[i] === 'number' ? null : parseDateParts(col[i]);
      if (!p) { xn[i] = NaN; continue; }
      if (p.tod != null) { xn[i] = p.tod; tods++; continue; }
      xn[i] = partsToMs(p, fmt.x.zone || BROWSER_ZONE);
      if (p.ms) subSecond = true;
    }
    if (tods > n / 2) kind = 'elapsed';   // times of day with no date: seconds since midnight
  } else if (kind === 'unix') {
    const mult = fmt.x.unit === 'ms' ? 1 : fmt.x.unit === 'us' ? 1e-3 : 1000;
    const col = table.cols[xi];
    for (let i = 0; i < n; i++) {
      xn[i] = parseNum(col[i]) * mult;
      if (xn[i] % 1000) subSecond = true;
    }
    kind = 'date';
  } else {
    const scale = X_UNITS[fmt.x.unit] || 1;
    const col = table.cols[xi];
    for (let i = 0; i < n; i++) xn[i] = parseNum(col[i]) * scale;
  }

  // Where the time jumps back toward its start: a restart
  const resets = [];
  let prev = NaN, runStart = NaN;
  for (let i = 0; i < n; i++) {
    const v = xn[i];
    if (!Number.isFinite(v)) continue;
    if (!Number.isFinite(runStart)) runStart = v;
    if (Number.isFinite(prev) && v < prev && prev - v > 0.5 * (prev - runStart)) { resets.push(i); runStart = v; }
    prev = v;
  }
  let runs = [];
  [0, ...resets].forEach((a, k) => runs.push([a, k < resets.length ? resets[k] : n]));
  if (fmt.resets === 'join' && runs.length > 1) {
    let lastEnd = NaN, step = 0;
    runs.forEach(([a, b], k) => {
      const finite = [];
      for (let i = a; i < b; i++) if (Number.isFinite(xn[i])) finite.push(i);
      if (!finite.length) return;
      if (k > 0) {
        const shift = lastEnd + step - xn[finite[0]];
        for (const i of finite) xn[i] += shift;
      }
      const diffs = [];
      for (let q = 1; q < Math.min(finite.length, 200); q++) diffs.push(xn[finite[q]] - xn[finite[q - 1]]);
      diffs.sort((p, q) => p - q);
      step = diffs.length ? diffs[Math.floor(diffs.length / 2)] : 0;
      lastEnd = xn[finite[finite.length - 1]];
    });
    runs = [[0, n]];
  }

  const colIndex = name => table.names.indexOf(name);
  const valueCols = Object.entries(fmt.columns).filter(([name, c]) => c.role === 'value' && colIndex(name) >= 0);
  const eventCols = Object.entries(fmt.columns).filter(([name, c]) => c.role === 'events' && colIndex(name) >= 0);
  const xTitle = kind === 'date' ? `Time (${BROWSER_ZONE})` : kind === 'row' ? 'Row'
    : `${xi >= 0 ? splitUnit(fmt.x.column).label.replace(/[_\s.-]*(ms|us|µs|s|sec|secs|seconds|millis|micros|min|mins|h)$/i, '') || 'time' : 'time'} (s)`;

  return runs.map(([a, b], run) => {
    const rows = [];
    for (let i = a; i < b; i++) if (Number.isFinite(xn[i])) rows.push(i);
    const zero = fmt.x.zero && kind !== 'date' && rows.length ? xn[rows[0]] : 0;
    const x = Float64Array.from(rows, i => xn[i] - zero);
    const xs = kind === 'date' ? Array.from(x, ms => msToUploadDisplay(ms, subSecond)) : Array.from(x);
    const key = `${rec.id}.${run}`;
    const fields = valueCols.map(([name, c], k) => {
      const ci = colIndex(name);
      const src = table.cols[ci];
      const unit = (c.unit || '').trim();
      const temp = TEMP_C_RE.test(unit) ? 'C' : TEMP_F_RE.test(unit) ? 'F' : null;
      const values = Float64Array.from(rows, i => {
        const v = typeof src[i] === 'number' ? src[i] : parseNum(src[i]);
        return temp === 'F' ? (v - 32) * 5 / 9 : v;
      });
      return {
        id: `u:${key}:${ci}`, upload: key, node: null, type: 'upload', def: k, col: ci, name,
        label: c.label || splitUnit(name).label, unit: temp ? '°C' : unit,
        key: temp ? 'tmp' : unit ? `u:${unit}` : `u:#${key}:${ci}`, values,
      };
    }).filter(f => f.values.some(Number.isFinite));
    const states = eventCols.map(([name]) => {
      const src = table.cols[colIndex(name)];
      return rows.map(i => String(src[i] ?? '').trim());
    });
    const color = (rec.colors && rec.colors[run]) || UPLOAD_COLORS[((rec.colorIndex || 0) + run) % UPLOAD_COLORS.length];
    const base = rec.name.replace(/\.[^.]+$/, '');
    const set = {
      key, rec, run, runs: runs.length, xKind: kind, xTitle, x, xs, fields, states, subSecond,
      color, name: runs.length > 1 ? `${rec.name} · run ${run + 1}` : rec.name,
      short: (base.length > 16 ? `${base.slice(0, 15)}…` : base) + (runs.length > 1 ? ` r${run + 1}` : ''),
      rowsDropped: (b - a) - rows.length, firstLine: table.lineNos ? table.lineNos[a] : null,
    };
    set.autoEvents = fmt.events === false ? [] : detectFlightEvents(set);
    const saved = rec.events && rec.events[run];
    set.events = fmt.events === false ? [] : (saved || set.autoEvents);
    set.eventsEdited = !!saved;
    return set;
  });
}

// ── Flight events ─────────────────────────────────────────────────────────────
// From a flight-state column when there is one (the moment its value first
// changes to each state), else estimated from altitude and acceleration and
// drawn as bands: the stretch the moment is somewhere in.

const EVENT_NAMES = ['Launch', '2nd stage ignition', 'Apogee', 'Drogue chute', 'Main chute', 'Chute deployment', 'Landing'];
const STATE_EVENTS = [
  { name: '2nd stage ignition', re: /stage.?2|2nd|second|sustainer|upper|ignition.?2|stage.?two/i },
  { name: 'Apogee', re: /apogee|peak/i },
  { name: 'Drogue chute', re: /drogue/i },
  { name: 'Main chute', re: /(^|[^a-z])main([^a-z]|$)/i },
  { name: 'Chute deployment', re: /chute|deploy|recovery/i },
  { name: 'Landing', re: /land|touch.?down|grounded|on.?ground/i },
  { name: 'Launch', re: /launch|lift.?off|boost|ignit|burn(?!out)|powered|ascen/i },
  { name: 'Apogee', re: /descen|falling/i },
];
const FLAG_NAME_RE = /launch|liftoff|apogee|drogue|main|chute|deploy|land|touchdown|ignit|stage/i;

const BEFORE_FLIGHT_RE = /^(pre|pad|idle|arm|ready|standby|init|calib|boot|startup|wait|safe)/i;
function eventFromText(value) {
  if (BEFORE_FLIGHT_RE.test(String(value).trim())) return null;
  const found = STATE_EVENTS.find(e => e.re.test(value));
  return found ? found.name : null;
}

function median(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : NaN;
}

function detectFlightEvents(set) {
  const events = [];
  const have = name => events.some(e => e.name === name);
  // A flight-state column: each state's first start
  for (const states of set.states) {
    let prev = null;
    states.forEach((s, i) => {
      if (s === prev || !s) { prev = s || prev; return; }
      prev = s;
      const name = eventFromText(s);
      if (name && !have(name)) events.push({ name, x: set.x[i], source: 'state' });
    });
  }
  // 0/1 columns named for an event (apogee_detected, ...): their first 1
  for (const f of set.fields) {
    if (!FLAG_NAME_RE.test(f.name)) continue;
    const vals = f.values;
    if (!vals.every(v => !Number.isFinite(v) || v === 0 || v === 1)) continue;
    const name = eventFromText(f.name);
    const i = vals.findIndex((v, k) => v === 1 && k > 0 && vals[k - 1] === 0);
    if (name && i > 0 && !have(name)) events.push({ name, x: set.x[i], source: 'state' });
  }
  const chute = ['Drogue chute', 'Main chute', 'Chute deployment'];
  const anyChute = events.some(e => chute.includes(e.name));
  for (const e of estimateFlightEvents(set)) {
    if (have(e.name) || (anyChute && chute.includes(e.name))) continue;
    events.push(e);
  }
  return events.sort((a, b) => a.x - b.x);
}

function movingMean(values, window) {
  const out = new Float64Array(values.length), half = Math.floor(window / 2);
  let sum = 0, count = 0, lo = 0, hi = -1;
  for (let i = 0; i < values.length; i++) {
    while (hi < Math.min(values.length - 1, i + half)) { hi++; sum += values[hi]; count++; }
    while (lo < i - half) { sum -= values[lo]; count--; lo++; }
    out[i] = sum / count;
  }
  return out;
}

function estimateFlightEvents(set) {
  const altField = set.fields.find(f => /alt|height|elev|baro|agl|asl/i.test(`${f.name} ${f.label}`) && !/gps/i.test(f.name))
    || set.fields.find(f => /alt|height|elev/i.test(`${f.name} ${f.label}`));
  if (!altField) return [];
  const idx = [];
  altField.values.forEach((v, i) => { if (Number.isFinite(v)) idx.push(i); });
  if (idx.length < 20) return [];
  const xs = idx.map(i => set.x[i]);
  const w = Math.max(3, Math.min(51, Math.round(idx.length / 400) | 1));
  const s = movingMean(idx.map(i => altField.values[i]), w);
  const n = s.length;
  const ground = median(Array.from(s.slice(0, Math.max(10, Math.floor(n * 0.02)))));
  let peak = 0;
  for (let i = 1; i < n; i++) if (s[i] > s[peak]) peak = i;
  const gain = s[peak] - ground;
  if (!(gain >= 5)) return [];
  const events = [];
  const at = i => xs[Math.max(0, Math.min(n - 1, i))];

  // Launch: rising through 10% of the climb, from where it left the ground
  let i1 = 0;
  while (i1 < peak && s[i1] < ground + 0.1 * gain) i1++;
  let i0 = i1;
  while (i0 > 0 && s[i0 - 1] > ground + 0.01 * gain) i0--;
  let launch = { name: 'Launch', x: at(i0 - 1), x2: at(i1), source: 'estimate' };

  // Acceleration: its bursts (motor burns) refine launch and find a 2nd stage
  const accFields = set.fields.filter(f => /acc/i.test(f.name));
  if (accFields.length) {
    const mag = idx.map(i => Math.sqrt(accFields.reduce((sum, f) => sum + (Number.isFinite(f.values[i]) ? f.values[i] ** 2 : 0), 0)));
    const base = median(mag.slice(0, Math.max(10, Math.floor(n * 0.02))));
    const sorted = [...mag].sort((a, b) => a - b);
    const top = sorted[Math.floor(sorted.length * 0.995)];
    const threshold = base + 0.35 * (top - base);
    const bursts = [];
    let start = -1;
    for (let i = 0; i <= peak; i++) {
      const on = mag[i] > threshold;
      if (on && start < 0) start = i;
      if (!on && start >= 0) { bursts.push([start, i]); start = -1; }
    }
    if (start >= 0) bursts.push([start, peak]);
    const real = bursts.filter(([a, b]) => b - a >= 2);
    if (real.length && top - base > 0) {
      const [a] = real[0];
      if (at(a) <= launch.x2) launch = { name: 'Launch', x: at(a - 1), x2: at(a + 1), source: 'estimate' };
      const second = real.find(([a2]) => a2 > real[0][1] + 2 && a2 < peak);
      if (second) events.push({ name: '2nd stage ignition', x: at(second[0] - 1), x2: at(second[0] + 1), source: 'estimate' });
    }
    // A jolt after apogee: a chute opening
    let jolt = -1, joltMag = 0;
    for (let i = peak + 1; i < n; i++) if (mag[i] > joltMag) { joltMag = mag[i]; jolt = i; }
    const spread = median(mag.slice(peak).map(v => Math.abs(v - base)));
    if (jolt > 0 && joltMag - base > 6 * Math.max(spread, 1e-9) && joltMag > threshold * 0.5) {
      events.push({ name: 'Chute deployment', x: at(jolt - 2), x2: at(jolt + 2), source: 'estimate' });
    }
  }
  events.push(launch);

  // Apogee: the top, as wide as the altitude stays within 0.5% of it
  let a0 = peak, a1 = peak;
  while (a0 > 0 && s[a0 - 1] >= s[peak] - 0.005 * gain) a0--;
  while (a1 < n - 1 && s[a1 + 1] >= s[peak] - 0.005 * gain) a1++;
  events.push({ name: 'Apogee', x: at(a0), x2: at(a1), source: 'estimate' });

  // Main chute (from altitude alone): where the fall suddenly slows
  if (!events.some(e => e.name === 'Chute deployment')) {
    const v = new Float64Array(n);
    for (let i = 1; i < n; i++) v[i] = (s[i] - s[i - 1]) / ((xs[i] - xs[i - 1]) || 1);
    const vs = movingMean(Array.from(v), w * 2 + 1);
    let fastest = peak;
    for (let i = peak; i < n; i++) if (vs[i] < vs[fastest]) fastest = i;
    let slow = fastest;
    while (slow < n - 1 && vs[slow] < 0.5 * vs[fastest]) slow++;
    const after = median(Array.from(vs.slice(slow, Math.min(n, slow + Math.max(10, Math.floor(n * 0.05))))));
    if (vs[fastest] < 0 && slow < n - 1 && s[slow] > ground + 0.05 * gain && after > 0.6 * vs[fastest] && after < 0) {
      events.push({ name: 'Main chute', x: at(fastest), x2: at(slow), source: 'estimate' });
    }
  }

  // Landing: back down to the ground and staying there
  let l0 = peak;
  while (l0 < n - 1 && s[l0] > ground + 0.05 * gain) l0++;
  let l1 = l0;
  while (l1 < n - 1 && s[l1] > ground + 0.01 * gain) l1++;
  if (l0 < n - 1) events.push({ name: 'Landing', x: at(l0), x2: at(l1), source: 'estimate' });
  return events;
}

// ── Storage: IndexedDB, so uploads survive a reload ───────────────────────────

function uploadDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(UPLOAD_DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('uploads', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function uploadDbDo(mode, fn) {
  const db = await uploadDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('uploads', mode);
    const result = fn(tx.objectStore('uploads'));
    tx.oncomplete = () => { db.close(); resolve(result && result.result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}
async function saveUploadRecord(rec) {
  try { await uploadDbDo('readwrite', st => st.put(rec)); }
  catch (e) { uploadStorageOk = false; console.warn('[uploads] not kept in this browser', e); }
}
async function deleteUploadRecord(id) {
  try { await uploadDbDo('readwrite', st => st.delete(id)); } catch (e) { /* non-fatal */ }
}
async function loadUploadRecords() {
  try { return (await uploadDbDo('readonly', st => st.getAll())) || []; }
  catch (e) { uploadStorageOk = false; console.warn('[uploads] IndexedDB unavailable', e); return []; }
}

// ── The field list and the picker ─────────────────────────────────────────────

function rebuildUploadSets() {
  uploadSets = [];
  for (const rec of uploadRecords) {
    try { uploadSets.push(...buildSets(rec, readTable(rec))); }
    catch (e) { console.warn('[uploads] could not read', rec.name, e); }
  }
}

function uploadSetByKey(key) { return uploadSets.find(s => s.key === key); }
function uploadFields() { return uploadSets.flatMap(s => s.fields); }
function uploadFieldSet(f) { return f && uploadSetByKey(f.upload); }

function selectedUploadSets() {
  const keys = new Set([...tsSelectedFields].map(id => id.split(':')[1]));
  if (analysisMode === 'scatter') {
    ['scatter-x-select', 'scatter-y-select'].forEach(id => keys.add((document.getElementById(id).value || '').split(':')[1]));
  }
  return uploadSets.filter(s => keys.has(s.key));
}

function uploadSelectionKind() {
  const fields = plottedFields().filter(Boolean);
  const set = fields.length ? uploadFieldSet(fields[0]) : null;
  return set ? set.xKind : (uploadSets[0] ? uploadSets[0].xKind : 'elapsed');
}

function uploadXTitle() {
  const fields = plottedFields().filter(Boolean);
  const set = fields.length ? uploadFieldSet(fields[0]) : uploadSets[0];
  return set ? set.xTitle : 'x';
}

// Per what a trend's slope and a rate of change are measured
function uploadRatePer() {
  const kind = uploadSelectionKind();
  if (kind === 'date') return { per: 1000, label: 's' };
  if (kind === 'row') return { per: 1, label: 'row' };
  return { per: 1, label: 's' };
}

function buildUploadPicker() {
  const fields = uploadFields();
  analysisFields = fields;
  [...tsSelectedFields].forEach(id => { if (!fields.some(f => f.id === id)) tsSelectedFields.delete(id); });
  assignCheckedColors();
  const wrap = document.getElementById('ts-field-picker');
  if (!uploadSets.length) {
    wrap.innerHTML = `<p class="upload-empty">No files yet. Upload a CSV, text or JSON file above, and each file
      gets a row here like a node does on the Garden tab.</p>`;
  } else {
    wrap.innerHTML = uploadSets.map(set => {
      const chips = set.fields.map(f => {
        const checked = tsSelectedFields.has(f.id);
        const color = pickedColors.get(f.id);
        return `<span class="field-chip${checked ? ' checked' : ''}" style="--field-color:${color || 'transparent'}" data-field="${f.id}">
          <label>
            <input type="checkbox" ${checked ? 'checked' : ''} onchange="toggleField('${f.id}', this.checked)">
            ${uploadEsc(chipLabel(f))}
          </label>
          <input type="color" class="swatch-picker" value="${color || '#888888'}" title="Change this line's color"
                 onchange="setFieldColor('${f.id}', this.value)">
        </span>`;
      }).join('') || '<span class="upload-empty">no number columns to plot: check the format</span>';
      const n = set.events.length;
      return `<div class="field-group upload-group" style="--node-color:${set.color}" data-set="${set.key}">
        <span class="field-group-name upload-name">
          <input type="color" class="upload-color" value="${set.color}" title="This file's color"
                 onchange="setUploadColor('${set.key}', this.value)">
          <span title="${uploadEsc(set.name)}">${uploadEsc(set.name)}</span>
        </span>${chips}
        <span class="upload-actions">
          <button type="button" class="action-btn" onclick="openUploadEvents('${set.key}')"
                  title="Flight events on this ${set.runs > 1 ? 'run' : 'file'}: launch, apogee, chutes, landing">⚑ Events${n ? ` (${n})` : ''}</button>
          <button type="button" class="action-btn" onclick="editUploadFormat('${set.rec.id}')" title="How this file is read: columns, labels, units, x axis">✎ Format</button>
          <button type="button" class="action-btn action-red" onclick="removeUpload('${set.rec.id}')" title="Remove this file from this browser">✕</button>
        </span>
      </div>`;
    }).join('');
  }
  updateShareAxesBtn();
  const opts = fields.map(f => `<option value="${f.id}">${uploadEsc(fieldLabel(f))}</option>`).join('');
  const xSel = document.getElementById('scatter-x-select');
  const ySel = document.getElementById('scatter-y-select');
  const keep = [xSel.value, ySel.value];
  xSel.innerHTML = opts;
  ySel.innerHTML = opts;
  xSel.value = fields.some(f => f.id === keep[0]) ? keep[0] : (fields[0]?.id ?? '');
  ySel.value = fields.some(f => f.id === keep[1]) ? keep[1] : (fields[1]?.id ?? fields[0]?.id ?? '');
  saveUploadSelection();
  updateFlightRangeBtn();
}

function saveUploadSelection() {
  if (analysisTab !== 'uploads') return;
  try { localStorage.setItem(UPLOAD_SELECTED_KEY, JSON.stringify([...tsSelectedFields])); } catch (e) { /* non-fatal */ }
}

// Only fields measured against the same kind of x axis (dates, elapsed
// time, or rows) can share a plot: picking one of another kind unticks the rest.
function uploadBeforeToggle(id) {
  const set = uploadFieldSet(fieldById(id));
  if (!set) return;
  const dropped = [...tsSelectedFields].filter(other => {
    const os = uploadFieldSet(fieldById(other));
    return os && os.xKind !== set.xKind;
  });
  dropped.forEach(other => {
    tsSelectedFields.delete(other);
    const chip = document.querySelector(`.field-chip[data-field="${other}"]`);
    if (chip) { chip.classList.remove('checked'); chip.querySelector('input[type="checkbox"]').checked = false; }
  });
  if (dropped.length) {
    const what = { date: 'dates and times', elapsed: 'time since the start', row: 'row numbers' };
    showAnalysisStatus(`Unticked ${dropped.length} field${dropped.length > 1 ? 's' : ''} plotted against ${what[uploadFieldSet(fieldById(dropped[0]))?.xKind] || 'another x axis'}: `
      + `this one is plotted against ${what[set.xKind]}, and one plot has one x axis.`, 'warn');
  }
}

async function setUploadColor(setKey, color) {
  const set = uploadSetByKey(setKey);
  if (!set) return;
  set.rec.colors = { ...(set.rec.colors || {}), [set.run]: color };
  await saveUploadRecord(set.rec);
  set.color = color;
  const row = document.querySelector(`.upload-group[data-set="${setKey}"]`);
  if (row) row.style.setProperty('--node-color', color);
  if (lastMultiAxis) drawMultiAxis();
}

// ── The data the modes plot ───────────────────────────────────────────────────

// Each field's points in [start, end] (the range boxes; null = no limit), in
// the shape extractPoints() passes straight through.
function uploadPackets(fields, start, end) {
  const packets = {};
  for (const f of fields) {
    const set = uploadFieldSet(f);
    const xs = [], ys = [];
    if (set) {
      for (let i = 0; i < set.x.length; i++) {
        const v = f.values[i], x = set.x[i];
        if (!Number.isFinite(v) || (start != null && x < start) || (end != null && x > end)) continue;
        xs.push(set.xs[i]);
        ys.push(v);
      }
    }
    packets[seriesKey(f)] = { uploaded: true, xs, ys };
  }
  return packets;
}

function parseRangeValue(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (uploadSelectionKind() === 'date') {
    const p = parseDateParts(t);
    return p && p.tod == null ? partsToMs(p, BROWSER_ZONE) : NaN;
  }
  return parseNum(t);
}

function uploadRange() {
  const from = parseRangeValue(document.getElementById('upload-range-from').value);
  const to = parseRangeValue(document.getElementById('upload-range-to').value);
  return [Number.isNaN(from) ? null : from, Number.isNaN(to) ? null : to];
}

function formatX(set, x) {
  if (x == null || !Number.isFinite(x)) return '';
  if (set.xKind === 'date') return msToUploadDisplay(x, set.subSecond);
  return String(Math.round(x * 1000) / 1000);
}

function setUploadRange(which) {
  const from = document.getElementById('upload-range-from');
  const to = document.getElementById('upload-range-to');
  if (which === 'all') { from.value = ''; to.value = ''; }
  else {
    const span = flightSpan();
    if (!span) { showAnalysisStatus('No launch or landing marked on the picked files.', 'warn'); return; }
    const { lo, hi, set } = span;
    const pad = (hi - lo) * 0.03;
    from.value = formatX(set, lo - pad);
    to.value = formatX(set, hi + pad);
  }
  runAnalysisPlot();
}

function flightSpan() {
  let lo = Infinity, hi = -Infinity, any = null;
  for (const set of selectedUploadSets()) {
    const launch = set.events.find(e => e.name === 'Launch');
    const landing = set.events.find(e => e.name === 'Landing');
    if (!launch && !landing) continue;
    any = set;
    lo = Math.min(lo, launch ? launch.x : set.x[0]);
    hi = Math.max(hi, landing ? (landing.x2 ?? landing.x) : set.x[set.x.length - 1]);
  }
  return any ? { lo, hi, set: any } : null;
}

function updateFlightRangeBtn() {
  const btn = document.getElementById('upload-flight-btn');
  if (btn) btn.hidden = !uploadSets.some(s => s.events.some(e => e.name === 'Launch' || e.name === 'Landing'));
}

// ── Drawing: thinning, the x axis, and flight events ─────────────────────────

function firstAtOrAfter(xs, v) {
  let lo = 0, hi = xs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid] < v) lo = mid + 1; else hi = mid; }
  return lo;
}

// Keep each bucket's lowest and highest point, in order.
function thinPoints(x, y, max) {
  const n = x.length, buckets = Math.max(1, Math.floor(max / 2));
  const size = n / buckets, ox = [], oy = [];
  for (let b = 0; b < buckets; b++) {
    const a = Math.floor(b * size), e = Math.min(n, Math.floor((b + 1) * size));
    if (a >= e) continue;
    let lo = a, hi = a;
    for (let i = a; i < e; i++) {
      if (y[i] < y[lo]) lo = i;
      if (y[i] > y[hi]) hi = i;
    }
    for (const i of lo === hi ? [lo] : lo < hi ? [lo, hi] : [hi, lo]) { ox.push(x[i]); oy.push(y[i]); }
  }
  return { x: ox, y: oy };
}

function uploadDecorate(traces, layout) {
  uploadThinned = false;
  const kind = uploadSelectionKind();
  layout.xaxis = { ...layout.xaxis, type: kind === 'date' ? 'date' : 'linear', title: { text: uploadXTitle() } };
  traces.forEach((t, k) => {
    if (!t.x || t.x.length <= DRAW_MAX_POINTS) return;
    let a = 0, b = t.x.length;
    const sorted = t.x[0] <= t.x[t.x.length - 1];
    if (uploadView && sorted) {
      a = Math.max(0, firstAtOrAfter(t.x, uploadView[0]) - 1);
      b = Math.min(t.x.length, firstAtOrAfter(t.x, uploadView[1]) + 1);
    }
    const xs = t.x.slice(a, b), ys = t.y.slice(a, b);
    if (xs.length > DRAW_MAX_POINTS) { const thin = thinPoints(xs, ys, DRAW_MAX_POINTS); traces[k] = { ...t, ...thin }; uploadThinned = true; }
    else traces[k] = { ...t, x: xs, y: ys };
    if (traces[k].mode === 'lines+markers' && traces[k].x.length > 2000) traces[k] = { ...traces[k], mode: 'lines' };
  });
  if (uploadView) layout.xaxis = { ...layout.xaxis, range: uploadView, autorange: false };
  if (['timeseries', 'trend', 'rate'].includes(analysisMode)) {
    const { shapes, annotations } = eventShapes(selectedUploadSets(), traces);
    layout.shapes = shapes;
    layout.annotations = annotations;
  }
}

function eventShapes(sets, traces) {
  const shapes = [], annotations = [];
  let lo = Infinity, hi = -Infinity;
  const num = v => (typeof v === 'number' ? v : new Date(v).getTime());
  for (const t of traces) if (t.x && t.x.length) { lo = Math.min(lo, num(t.x[0])); hi = Math.max(hi, num(t.x[t.x.length - 1])); }
  const multi = sets.length > 1;
  for (const set of sets) {
    const toAxis = v => (set.xKind === 'date' ? msToUploadDisplay(v, set.subSecond) : v);
    for (const e of set.events) {
      const x0 = e.x, x1 = e.x2 != null ? e.x2 : null;
      const mid = x1 != null ? (x0 + x1) / 2 : x0;
      if (!(mid >= lo && mid <= hi)) continue;   // off the plot (shapes would widen its x axis)
      if (x1 != null && x1 !== x0) {
        shapes.push({ type: 'rect', xref: 'x', yref: 'paper', x0: toAxis(x0), x1: toAxis(x1), y0: 0, y1: 1,
                      fillcolor: set.color, opacity: 0.16, line: { width: 0 }, layer: 'below' });
      } else {
        shapes.push({ type: 'line', xref: 'x', yref: 'paper', x0: toAxis(x0), x1: toAxis(x0), y0: 0, y1: 1,
                      line: { color: set.color, width: 1.5, dash: 'dot' }, layer: 'below' });
      }
      annotations.push({ x: toAxis(mid), y: 1, xref: 'x', yref: 'paper', showarrow: false, textangle: -90,
                         xanchor: 'right', yanchor: 'top', font: { size: 10, color: set.color },
                         text: uploadEsc(e.name + (e.source === 'estimate' ? ' (est.)' : '') + (multi ? ` · ${set.short}` : '')) });
    }
  }
  annotations.sort((a, b) => (typeof a.x === 'number' ? a.x - b.x : String(a.x).localeCompare(String(b.x))));
  const close = (hi - lo) * 0.03;
  annotations.forEach((a, k) => {
    const prev = annotations[k - 1];
    if (prev && Math.abs(num(a.x) - num(prev.x)) < close && prev.y === 1) a.y = 0.55;
  });
  return { shapes, annotations };
}

function uploadAfterDraw(gd) {
  if (!gd || gd._uploadHooks) return;
  gd._uploadHooks = true;
  let redrawing = false;
  gd.on('plotly_relayout', ev => {
    if (analysisTab !== 'uploads' || redrawing || !lastMultiAxis) return;
    if (ev['xaxis.autorange']) uploadView = null;
    else if (ev['xaxis.range[0]'] !== undefined) uploadView = [ev['xaxis.range[0]'], ev['xaxis.range[1]']];
    else if (Array.isArray(ev['xaxis.range'])) uploadView = ev['xaxis.range'];
    else return;
    if (!uploadThinned && uploadView) return;   // nothing thinned: the zoom is already exact
    redrawing = true;
    Promise.resolve(drawMultiAxis()).finally(() => { redrawing = false; });
  });
  gd.on('plotly_click', ev => {
    if (analysisTab !== 'uploads' || !uploadPick || !ev.points || !ev.points.length) return;
    const set = uploadSetByKey(uploadPick.setKey);
    if (!set) return;
    const raw = ev.points[0].x;
    const x = set.xKind === 'date' ? new Date(String(raw).replace(' ', 'T')).getTime() : Number(raw);
    const list = currentEditorEvents();
    if (uploadPick.row != null && list[uploadPick.row]) list[uploadPick.row].x = x;
    else list.push({ name: 'Event', x, source: 'manual' });
    uploadPick = null;
    saveEditorEvents(list);
  });
}

// ── Upload: reading files, the format editor ─────────────────────────────────

let uploadQueue = [];
let uploadEditing = null;   // { rec, table, fmt, existing }
let uploadBatchFormat = null;

async function onUploadFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  if (analysisTab !== 'uploads') setAnalysisTab('uploads');
  const readFiles = [];
  for (const file of files) {
    if (file.size > 200 * 1024 * 1024) { showAnalysisStatus(`${file.name} is over 200 MB: too big to read in a browser.`, true); continue; }
    readFiles.push({ name: file.name, size: file.size, text: await file.text() });
  }
  // Format files first: they say how to read the data files beside them
  uploadBatchFormat = null;
  const data = [];
  for (const f of readFiles) {
    let parsed = null;
    if (/\.json$/i.test(f.name) && /garden_upload_format/.test(f.text.slice(0, 500))) {
      try { parsed = JSON.parse(f.text); } catch (e) { /* treat as data */ }
    }
    if (parsed && isFormatFile(parsed)) {
      (parsed.formats || []).forEach(({ signature, format }) => { if (signature && format) rememberFormat(signature, format); });
      if (parsed.formats && parsed.formats[0]) uploadBatchFormat = parsed.formats[0].format;
      showAnalysisStatus(`Loaded the format "${parsed.name || f.name}": files with the same columns will be read with it.`);
    } else {
      data.push(f);
    }
  }
  uploadQueue.push(...data);
  if (!uploadEditing) nextUpload();
}

function newUploadId() { return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`; }

async function nextUpload() {
  const f = uploadQueue.shift();
  if (!f) { uploadEditing = null; return; }
  const rec = { id: newUploadId(), name: f.name, size: f.size, text: f.text, format: {}, events: {},
                colorIndex: uploadSets.length,   // the next color after every row so far (runs included)
                added: new Date().toISOString() };
  let table;
  try { table = readTable(rec); }
  catch (e) { showAnalysisStatus(`Couldn't read ${f.name}: ${e.message}`, true); return nextUpload(); }
  if (table.source === 'format') {
    showAnalysisStatus(`${f.name} is a format file: upload it together with the data files it describes.`, 'warn');
    return nextUpload();
  }
  const embedded = table.layout && table.layout.embedded;
  const known = embedded ? null : matchingFormat(rec);
  const own = table.ownExport || (table.names[0] || '').startsWith('time (Pi');
  if (embedded || known || own) {
    const base = embedded || known || {};
    rec.format = parseOptions(base);
    try { table = readTable(rec); } catch (e) { /* keep the first reading */ }
    rec.format = guessFormat(table, base);
    if (embedded && embedded.savedEvents) rec.events = embedded.savedEvents;
    rec.format.signature = tableSignature(table);
    await addUploadRecord(rec);
    showAnalysisStatus(`Added ${f.name}${known ? `, read with the saved format${known.name ? ` "${known.name}"` : ''}` : ''}. ✎ Format changes how it's read.`);
    return nextUpload();
  }
  openUploadSetup(rec, table, uploadBatchFormat || {}, false);
}

async function addUploadRecord(rec) {
  uploadRecords = uploadRecords.filter(r => r.id !== rec.id).concat(rec);
  await saveUploadRecord(rec);
  rebuildUploadSets();
  // Pick a few of a new file's fields when nothing is picked yet
  if (!tsSelectedFields.size) {
    const first = uploadSets.find(s => s.rec.id === rec.id);
    const pick = first && (first.fields.find(f => /alt|height/i.test(f.label)) || first.fields[0]);
    if (pick) tsSelectedFields.add(pick.id);
  }
  buildUploadPicker();
  renderUploadBar();
  await runAnalysisPlot();
}

async function removeUpload(id) {
  const rec = uploadRecords.find(r => r.id === id);
  if (!rec || !confirm(`Remove ${rec.name} from this browser?`)) return;
  uploadRecords = uploadRecords.filter(r => r.id !== id);
  await deleteUploadRecord(id);
  rebuildUploadSets();
  closeUploadEvents();
  buildUploadPicker();
  renderUploadBar();
  plotUploadsOrHint();
}

// Plot the picked fields, or say how to pick some (not an error on this tab)
function plotUploadsOrHint() {
  if (tsSelectedFields.size || analysisMode === 'scatter') return runAnalysisPlot();
  if (typeof Plotly !== 'undefined') Plotly.purge('analysis-plot');
  lastMultiAxis = null;
  showAnalysisStatus(uploadSets.length ? 'Tick a field above to plot it.' : '');
}

function editUploadFormat(id) {
  const rec = uploadRecords.find(r => r.id === id);
  if (!rec) return;
  closeUploadEvents();
  const draft = { ...rec, format: { ...rec.format } };
  let table;
  try { table = readTable(draft); } catch (e) { showAnalysisStatus(`Couldn't read ${rec.name}: ${e.message}`, true); return; }
  openUploadSetup(draft, table, rec.format, true);
}

function openUploadSetup(rec, table, base, existing) {
  if (!existing && Object.keys(parseOptions(base)).length) {
    try { table = readTable({ ...rec, format: parseOptions(base) }); } catch (e) { /* keep the first reading */ }
  }
  const fmt = guessFormat(table, base);
  rec.format = fmt;
  uploadEditing = { rec, table, fmt, existing };
  renderUploadSetup();
  document.getElementById('upload-setup').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

const UNIT_SUGGESTIONS = ['m', 'ft', 'km', 'm/s', 'ft/s', 'm/s²', 'g', '°C', '°F', 'Pa', 'hPa', 'kPa', 'psi',
                          'V', 'mV', 'A', 'mA', 'W', '%', 'deg', 'deg/s', 'rad/s', 'uT', 'N', 'lux', 's'];

function renderUploadSetup() {
  const el = document.getElementById('upload-setup');
  const { rec, table, fmt, existing } = uploadEditing;
  const lay = table.layout || {};
  const isText = table.source === 'text';
  const lineCount = lay.lines ? lay.lines.length : table.rowCount;
  const delimName = v => (DELIMITERS.find(d => d.value === v) || { name: v }).name;

  let raw = '';
  if (isText) {
    const shown = new Set();
    const first = Math.max(0, Math.min(lay.headerIdx >= 0 ? lay.headerIdx : lay.dataStart, lay.dataStart) - 6);
    for (let i = first; i < Math.min(lay.lines.length, lay.dataStart + 6); i++) shown.add(i);
    raw = [...shown].map(i => {
      const cls = i === lay.headerIdx ? 'us-l-header' : i === lay.unitsIdx ? 'us-l-units' : i >= lay.dataStart ? 'us-l-data' : 'us-l-skip';
      const line = lay.lines[i].length > 160 ? `${lay.lines[i].slice(0, 160)}…` : lay.lines[i];
      return `<span class="${cls}"><span class="us-ln">${i + 1}</span>${uploadEsc(line)}</span>`;
    }).join('\n');
    if (first > 0) raw = `<span class="us-l-skip">…</span>\n${raw}`;
  }

  const headerOpts = ['<option value="auto">find it</option>', '<option value="0">none</option>']
    .concat(Array.from({ length: Math.min(60, lineCount) }, (_, i) => `<option value="${i + 1}">line ${i + 1}</option>`)).join('');
  const sample = i => {
    const out = [];
    for (let r = 0; r < table.rowCount && out.length < 3; r++) {
      const v = table.cols[i][r];
      if (v !== '' && !(typeof v === 'number' && Number.isNaN(v))) out.push(typeof v === 'number' ? String(Math.round(v * 1e6) / 1e6) : String(v).slice(0, 24));
    }
    return out.join(', ');
  };
  const roles = [['value', 'a value to plot'], ['x', 'the x axis'], ['events', 'flight states'], ['skip', 'skip']];
  const rows = table.names.map((name, i) => {
    const c = fmt.columns[name] || { role: 'skip', label: name, unit: '' };
    return `<tr data-col="${uploadEsc(name)}">
      <td class="us-colname" title="${uploadEsc(name)}">${uploadEsc(name)}<span class="us-kind">${table.kinds[i]}</span></td>
      <td class="us-sample">${uploadEsc(sample(i))}</td>
      <td><select class="us-role" onchange="usSetRole(${i}, this.value)">${roles.map(([v, t]) =>
        `<option value="${v}"${c.role === v ? ' selected' : ''}>${t}</option>`).join('')}</select></td>
      <td><input class="us-label" value="${uploadEsc(c.label)}" onchange="usSetColumn(${i}, 'label', this.value)"${c.role === 'value' ? '' : ' disabled'}></td>
      <td><input class="us-unit" list="us-units" value="${uploadEsc(c.unit)}" onchange="usSetColumn(${i}, 'unit', this.value)"${c.role === 'value' ? '' : ' disabled'}></td>
    </tr>`;
  }).join('');

  const kind = fmt.x.column ? fmt.x.kind : 'row';
  const xName = fmt.x.column ? `<strong>${uploadEsc(fmt.x.column)}</strong>` : '<strong>row number</strong> (no column is the x axis)';
  const unitSel = kind === 'elapsed'
    ? `<label>in <select id="us-xunit" onchange="usSetX('unit', this.value)">${Object.keys(X_UNITS).map(u =>
        `<option value="${u}"${fmt.x.unit === u ? ' selected' : ''}>${X_UNIT_NAMES[u]}</option>`).join('')}</select></label>`
    : kind === 'unix'
      ? `<label>in <select id="us-xunit" onchange="usSetX('unit', this.value)">${['s', 'ms'].map(u =>
          `<option value="${u}"${fmt.x.unit === u ? ' selected' : ''}>${X_UNIT_NAMES[u]}</option>`).join('')}</select></label>` : '';
  const zoneSel = kind === 'date' || kind === 'unix'
    ? (kind === 'date' ? `<label>in the time zone <select id="us-zone" onchange="usSetX('zone', this.value)">${timeZoneList(fmt.x.zone).map(z =>
        `<option value="${uploadEsc(z)}"${z === fmt.x.zone ? ' selected' : ''}>${uploadEsc(z)}${z === BROWSER_ZONE ? ' (yours)' : ''}</option>`).join('')}</select></label>
        <span class="us-note">Times that name their own zone (like "Z" or "+02:00") keep it. The plot shows your time.</span>` : '')
    : '';
  const zero = kind === 'elapsed' || kind === 'row'
    ? `<label><input type="checkbox" id="us-zero" ${fmt.x.zero ? 'checked' : ''} onchange="usSetX('zero', this.checked)"> start at 0</label>` : '';

  // What this format makes of the file
  let sets = [], error = '';
  try { sets = buildSets({ ...rec, format: fmt }, table); } catch (e) { error = e.message; }
  const resets = sets.length > 1 ? sets.length - 1 : 0;
  const resetsHtml = (resets || fmt.resets === 'join') ? `
    <div class="us-row">
      <span>The time goes back to the start ${resets || 'at least one'} time${resets === 1 ? '' : 's'}${sets[1] && sets[1].firstLine ? ` (first at line ${sets[1].firstLine})` : ''}. Plot it as</span>
      <label><input type="radio" name="us-resets" value="split" ${fmt.resets !== 'join' ? 'checked' : ''} onchange="usSet('resets', 'split')"> separate runs (several flights in one file)</label>
      <label><input type="radio" name="us-resets" value="join" ${fmt.resets === 'join' ? 'checked' : ''} onchange="usSet('resets', 'join')"> one run, the time counting on (a logger that restarted mid-flight)</label>
    </div>` : '';
  const evSource = sets.length && sets[0].autoEvents.length
    ? `found: ${sets[0].autoEvents.map(e => e.name + (e.source === 'estimate' ? ' (est.)' : '')).join(', ')}`
    : 'none found: no flight-state column, or no altitude column to estimate them from';
  const summary = error ? `<span class="us-error">${uploadEsc(error)}</span>` : sets.map(s =>
    `${uploadEsc(s.name)}: ${s.x.length.toLocaleString()} rows, ${s.fields.length} value column${s.fields.length === 1 ? '' : 's'}, x from ${uploadEsc(formatX(s, s.x[0]))} to ${uploadEsc(formatX(s, s.x[s.x.length - 1]))}${s.rowsDropped ? ` (${s.rowsDropped} rows with no x left out)` : ''}`).join('<br>');

  el.hidden = false;
  el.innerHTML = `
    <div class="us-head">
      <strong>${existing ? 'Format of' : 'Reading'} ${uploadEsc(rec.name)}</strong>
      <span class="us-note">${lineCount.toLocaleString()} ${isText ? 'lines' : 'rows'}${uploadQueue.length ? ` · ${uploadQueue.length} more file${uploadQueue.length > 1 ? 's' : ''} after this` : ''}</span>
    </div>
    <p class="us-note">Check how the file is read: the preview at the bottom updates as you change things.
      Save the format file to skip these questions next time (upload it together with the data).</p>
    ${isText ? `
    <div class="us-row">
      <label>Values separated by <select id="us-delim" onchange="usSetParse('delimiter', this.value)">
        ${DELIMITERS.map(d => `<option value="${uploadEsc(d.value)}"${lay.delimiter === d.value ? ' selected' : ''}>${d.name}</option>`).join('')}
      </select></label>
      <label>Header on <select id="us-header" onchange="usSetParse('headerLine', this.value)">${headerOpts}</select></label>
      <label title="Values in brackets, like (1.2 3.4 5.6), become a column each"><input type="checkbox" id="us-groups" ${fmt.splitGroups !== false ? 'checked' : ''} onchange="usSetParse('splitGroups', this.checked)"> split (a b c) into columns</label>
      <label title="1,5 means one and a half"><input type="checkbox" id="us-dcomma" ${fmt.decimalComma ? 'checked' : ''} ${lay.delimiter === ',' ? 'disabled' : ''} onchange="usSetParse('decimalComma', this.checked)"> decimal commas</label>
    </div>
    <pre class="us-raw">${raw}</pre>
    <p class="us-note"><span class="us-key us-l-header">header</span> <span class="us-key us-l-units">units</span> <span class="us-key us-l-data">data</span> <span class="us-key us-l-skip">skipped (notes above the header)</span>${table.oddRows ? ` · ${table.oddRows.toLocaleString()} rows have a different number of values: read as far as they go` : ''}</p>` : ''}
    <div class="us-cols-wrap"><table class="us-cols">
      <thead><tr><th>Column</th><th>First values</th><th>Use as</th><th>Label</th><th>Unit</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <datalist id="us-units">${UNIT_SUGGESTIONS.map(u => `<option value="${u}">`).join('')}</datalist>
    <div class="us-row" id="us-x-row">
      <span>X axis: ${xName}</span>
      ${fmt.x.column ? `<label>holds <select id="us-xkind" onchange="usSetX('kind', this.value)">
        ${[['elapsed', 'time since a start'], ['date', 'dates and times'], ['unix', 'Unix time'], ['row', 'a count (no unit)']].map(([v, t]) =>
          `<option value="${v}"${kind === v ? ' selected' : ''}>${t}</option>`).join('')}
      </select></label>` : ''}
      ${unitSel} ${zoneSel} ${zero}
    </div>
    ${resetsHtml}
    <div class="us-row">
      <label><input type="checkbox" id="us-events" ${fmt.events !== false ? 'checked' : ''} onchange="usSet('events', this.checked)"> Mark flight events</label>
      <span class="us-note">${fmt.events !== false ? uploadEsc(evSource) : 'off'}</span>
    </div>
    <div class="us-row">
      <label>Format name <input id="us-fmtname" value="${uploadEsc(fmt.name || '')}" placeholder="e.g. my flight computer" onchange="usSet('name', this.value, false)"></label>
    </div>
    <p class="us-summary" id="us-summary">${summary}</p>
    <div id="us-preview" class="us-preview"></div>
    <div class="us-actions">
      <button type="button" class="action-btn" onclick="downloadFormatFile([uploadEditing.rec])" title="Save these settings, to upload with later files">⤓ Format file</button>
      <button type="button" class="action-btn action-red" onclick="cancelUploadSetup()">Cancel</button>
      <button type="button" id="us-add" class="plot-like-btn" onclick="finishUploadSetup()">${existing ? 'Save' : 'Add'}</button>
    </div>`;
  if (isText) document.getElementById('us-header').value = fmt.headerLine === 'auto' ? 'auto' : String(fmt.headerLine);
  drawUploadPreview(sets);
}

// Labels, units and the name don't change the editor itself: just the preview
function refreshUploadPreview() {
  const { rec, table, fmt } = uploadEditing;
  let sets = [];
  try { sets = buildSets({ ...rec, format: fmt }, table); } catch (e) { /* shown on the next full render */ }
  drawUploadPreview(sets);
}

function drawUploadPreview(sets) {
  const el = document.getElementById('us-preview');
  if (!el || typeof Plotly === 'undefined') return;
  const traces = [];
  const set = sets[0];
  if (!set) { Plotly.purge(el); return; }
  const fields = set.fields.slice(0, 4);
  fields.forEach((f, k) => {
    const xs = [], ys = [];
    for (let i = 0; i < set.x.length; i++) if (Number.isFinite(f.values[i])) { xs.push(set.xs[i]); ys.push(f.values[i]); }
    const thin = xs.length > PREVIEW_MAX_POINTS ? thinPoints(xs, ys, PREVIEW_MAX_POINTS) : { x: xs, y: ys };
    traces.push({ ...thin, type: 'scatter', mode: 'lines', name: uploadEsc(f.label + (f.unit ? ` (${f.unit})` : '')),
                  line: { color: FIELD_COLORS[k % FIELD_COLORS.length], width: 1.5 }, yaxis: k ? `y${k + 1}` : 'y' });
  });
  const layout = {
    ...PLOTLY_LAYOUT_BASE, height: 240, margin: { l: 40, r: 10, t: 24, b: 36 }, showlegend: true,
    xaxis: { ...PLOTLY_LAYOUT_BASE.xaxis, type: set.xKind === 'date' ? 'date' : 'linear', title: { text: set.xTitle } },
    yaxis: { ...PLOTLY_LAYOUT_BASE.yaxis, showticklabels: fields.length === 1 },
  };
  for (let k = 1; k < fields.length; k++) layout[`yaxis${k + 1}`] = { overlaying: 'y', visible: false };
  const ev = eventShapes([set], traces);
  layout.shapes = ev.shapes;
  layout.annotations = ev.annotations;
  Plotly.react(el, traces, layout, { responsive: true, displaylogo: false, displayModeBar: false, staticPlot: true });
}

// Editor changes. Reading options (separator, header...) read the file again.
function usSetParse(key, value) {
  const { rec, fmt } = uploadEditing;
  fmt[key] = key === 'headerLine' ? (value === 'auto' ? 'auto' : Number(value)) : value;
  const draft = { ...rec, format: fmt };
  try {
    const table = readTable(draft);
    const kept = { ...fmt, columns: fmt.columns, x: fmt.x };
    uploadEditing.table = table;
    uploadEditing.fmt = guessFormat(table, kept);
    uploadEditing.fmt.delimiter = fmt.delimiter;
    uploadEditing.fmt.headerLine = fmt.headerLine;
    uploadEditing.rec.format = uploadEditing.fmt;
  } catch (e) { showAnalysisStatus(`Couldn't read it that way: ${e.message}`, true); }
  renderUploadSetup();
}

function usSet(key, value, rerender = true) {
  uploadEditing.fmt[key] = value;
  if (rerender) renderUploadSetup(); else refreshUploadPreview();
}

function usSetRole(i, role) {
  const { table, fmt } = uploadEditing;
  const name = table.names[i];
  if (role === 'x') {
    for (const c of Object.values(fmt.columns)) if (c.role === 'x') c.role = table.kinds[i] === 'num' ? 'value' : 'skip';
    fmt.x = { ...fmt.x, ...guessX(table, i) };
  } else if (fmt.columns[name].role === 'x') {
    fmt.x = { ...fmt.x, column: null, kind: 'row' };
  }
  fmt.columns[name] = { ...fmt.columns[name], role };
  renderUploadSetup();
}

function usSetColumn(i, key, value) {
  const name = uploadEditing.table.names[i];
  uploadEditing.fmt.columns[name] = { ...uploadEditing.fmt.columns[name], [key]: value.trim() };
  refreshUploadPreview();
}

function usSetX(key, value) {
  uploadEditing.fmt.x = { ...uploadEditing.fmt.x, [key]: value };
  if (key === 'kind' && value === 'unix' && !['s', 'ms'].includes(uploadEditing.fmt.x.unit)) uploadEditing.fmt.x.unit = 's';
  renderUploadSetup();
}

function cancelUploadSetup() {
  document.getElementById('upload-setup').hidden = true;
  uploadEditing = null;
  nextUpload();
}

async function finishUploadSetup() {
  const { rec, table, fmt, existing } = uploadEditing;
  fmt.signature = tableSignature(table);
  if (table.layout && table.layout.delimiter) fmt.delimiter = table.layout.delimiter;
  rec.format = fmt;
  rememberFormat(fmt.signature, fmt);
  if (existing) {
    const old = uploadRecords.find(r => r.id === rec.id);
    if (old && JSON.stringify(old.format.x) !== JSON.stringify(fmt.x)) rec.events = {};   // marked on the old x axis
  }
  document.getElementById('upload-setup').hidden = true;
  uploadEditing = null;
  await addUploadRecord(rec);
  nextUpload();
}

// ── The upload bar, the events editor ─────────────────────────────────────────

function renderUploadBar() {
  const note = document.getElementById('upload-storage-note');
  if (note) note.hidden = uploadStorageOk;
}

let eventsEditing = null;   // set key

function openUploadEvents(setKey) {
  eventsEditing = setKey;
  renderUploadEvents();
  document.getElementById('upload-events').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function closeUploadEvents() {
  eventsEditing = null;
  uploadPick = null;
  const el = document.getElementById('upload-events');
  if (el) el.hidden = true;
}

function currentEditorEvents() {
  const set = uploadSetByKey(eventsEditing);
  return set ? set.events.map(e => ({ ...e })) : [];
}

function renderUploadEvents() {
  const el = document.getElementById('upload-events');
  const set = uploadSetByKey(eventsEditing);
  if (!set) { closeUploadEvents(); return; }
  const rows = set.events.map((e, i) => `<div class="ue-row">
      <input class="ue-name" list="ue-names" value="${uploadEsc(e.name)}" onchange="ueEdit(${i}, 'name', this.value)" aria-label="Event name">
      <input class="ue-x" value="${uploadEsc(formatX(set, e.x))}" onchange="ueEdit(${i}, 'x', this.value)" aria-label="At">
      <span class="us-note">to</span>
      <input class="ue-x" value="${uploadEsc(formatX(set, e.x2))}" placeholder="(a line)" onchange="ueEdit(${i}, 'x2', this.value)" aria-label="Band ends at">
      <button type="button" class="action-btn" onclick="uePick(${i})" title="Click a point on the plot to put it there">◎</button>
      <button type="button" class="action-btn action-red" onclick="ueRemove(${i})" title="Remove this event">✕</button>
      <span class="us-note ue-source">${e.source === 'estimate' ? 'estimated' : e.source === 'state' ? 'from the file' : 'yours'}</span>
    </div>`).join('');
  el.hidden = false;
  el.innerHTML = `
    <div class="us-head"><strong style="color:${set.color}">Flight events · ${uploadEsc(set.name)}</strong>
      <span class="us-note">${set.eventsEdited ? 'edited by you' : 'found automatically'}. A band marks an estimate: the moment is somewhere inside it.
      Times are on the x axis (${uploadEsc(set.xTitle)}).</span></div>
    ${rows || '<p class="us-note">No events marked.</p>'}
    <datalist id="ue-names">${EVENT_NAMES.map(n => `<option value="${n}">`).join('')}</datalist>
    <div class="us-actions">
      <button type="button" class="action-btn action-teal" onclick="uePick(null)">＋ Add on the plot</button>
      <button type="button" class="action-btn" onclick="ueAdd()">＋ Add by value</button>
      <button type="button" class="action-btn" onclick="ueAuto()" title="Throw away your edits and find them again">Find automatically</button>
      <button type="button" class="action-btn action-red" onclick="ueClear()">Remove all</button>
      <button type="button" class="action-btn" onclick="closeUploadEvents()">Done</button>
    </div>
    <p class="us-note" id="ue-status">${uploadPick ? 'Click a point on any line in the plot.' : ''}</p>`;
}

async function saveEditorEvents(list, rerender = true) {
  const set = uploadSetByKey(eventsEditing);
  if (!set) return;
  set.rec.events = { ...(set.rec.events || {}), [set.run]: list.map(e => ({ ...e })) };
  await saveUploadRecord(set.rec);
  set.events = list;
  set.eventsEdited = true;
  if (rerender) { renderUploadEvents(); buildUploadPicker(); }
  if (lastMultiAxis) drawMultiAxis();
}

function ueValue(set, text) {
  const t = String(text).trim();
  if (!t) return null;
  if (set.xKind === 'date') { const p = parseDateParts(t); return p && p.tod == null ? partsToMs(p, BROWSER_ZONE) : NaN; }
  return parseNum(t);
}

function ueEdit(i, key, value) {
  const set = uploadSetByKey(eventsEditing);
  const list = currentEditorEvents();
  if (!set || !list[i]) return;
  if (key === 'name') list[i].name = value.trim() || 'Event';
  else {
    const v = ueValue(set, value);
    if (Number.isNaN(v)) { showAnalysisStatus(`"${value}" isn't a value on this x axis.`, 'warn'); return; }
    if (key === 'x2') { if (v == null) delete list[i].x2; else list[i].x2 = v; } else if (v != null) list[i].x = v;
  }
  list[i].source = 'manual';
  const row = document.querySelectorAll('#upload-events .ue-row')[i];
  if (row) row.querySelector('.ue-source').textContent = 'yours';
  saveEditorEvents(list, false);
}

function ueRemove(i) { const list = currentEditorEvents(); list.splice(i, 1); saveEditorEvents(list); }
function ueClear() { saveEditorEvents([]); }
function ueAdd() {
  const set = uploadSetByKey(eventsEditing);
  if (!set) return;
  const list = currentEditorEvents();
  list.push({ name: 'Event', x: set.x[0], source: 'manual' });
  saveEditorEvents(list);
}
function uePick(row) {
  uploadPick = { setKey: eventsEditing, row };
  const status = document.getElementById('ue-status');
  if (status) status.textContent = 'Click a point on any line in the plot.';
}
async function ueAuto() {
  const set = uploadSetByKey(eventsEditing);
  if (!set) return;
  const events = { ...(set.rec.events || {}) };
  delete events[set.run];
  set.rec.events = events;
  await saveUploadRecord(set.rec);
  set.events = set.autoEvents;
  set.eventsEdited = false;
  renderUploadEvents();
  buildUploadPicker();
  if (lastMultiAxis) drawMultiAxis();
}

// ── Downloads from the Uploads tab ────────────────────────────────────────────

function downloadFormatFile(recs) {
  const list = (recs || []).filter(r => r && r.format);
  if (!list.length) { showAnalysisStatus('Upload a file first: its format is what gets saved.', 'warn'); return; }
  const formats = list.map(r => ({ signature: r.format.signature || '', file: r.name, format: { ...r.format } }));
  const name = (list[0].format.name || list[0].name.replace(/\.[^.]+$/, '')).replace(/[^\w.-]+/g, '_');
  saveFile(JSON.stringify({
    garden_upload_format: 1,
    name: list[0].format.name || '',
    note: 'How the garden dashboard reads these files. Upload it together with data files laid out the same way.',
    formats,
  }, null, 1), `${name}.format.json`, 'application/json');
  showAnalysisStatus(`Saved ${name}.format.json. Upload it with later files laid out the same way to skip the questions.`);
}

function downloadPlottedFormats() {
  const ids = new Set(plottedFields().filter(Boolean).map(f => uploadFieldSet(f)?.rec.id));
  const recs = uploadRecords.filter(r => ids.has(r.id));
  downloadFormatFile(recs.length ? recs : uploadRecords);
}

async function downloadUploadData(format) {
  const fields = plottedFields().filter(Boolean);
  if (!fields.length) { showAnalysisStatus('Pick at least one field to download.', 'warn'); return; }
  const [start, end] = uploadRange();
  const packets = uploadPackets(fields, start, end);
  const series = fields.map(f => {
    const { xs, ys } = packets[seriesKey(f)];
    const values = convertForField(f, ys);
    return { f, points: xs.map((x, i) => [x, values[i]]) };
  });
  const count = series.reduce((n, s) => n + s.points.length, 0);
  if (!count) { showAnalysisStatus('No readings for those fields in this range, so nothing to download.', 'warn'); return; }
  const sets = [...new Set(fields.map(uploadFieldSet))];
  const kind = sets[0].xKind;
  const xTitle = kind === 'date' ? `time (${offsetLabel(-new Date().getTimezoneOffset())})` : uploadXTitle().toLowerCase();
  const unitOf = f => (isTempField(f) ? (useFahrenheit ? '°F' : '°C') : f.unit);
  const base = sets.length === 1 ? sets[0].rec.name.replace(/\.[^.]+$/, '') + (sets[0].runs > 1 ? `_run${sets[0].run + 1}` : '') : 'uploads';
  const name = `${base.replace(/[^\w.-]+/g, '_')}_plotted.${format}`;
  const events = sets.flatMap(s => s.events.map(e => ({ ...e, file: s.name })));
  if (format === 'csv') {
    const rows = new Map();
    series.forEach(({ points }, i) => {
      for (const [x, v] of points) {
        if (!rows.has(x)) rows.set(x, new Array(series.length).fill(''));
        rows.get(x)[i] = v;
      }
    });
    const keys = [...rows.keys()].sort((a, b) => (typeof a === 'number' ? a - b : String(a).localeCompare(String(b))));
    const heads = series.map(({ f }) => `${f.label}${unitOf(f) ? ` (${unitOf(f)})` : ''}${sets.length > 1 ? ` · ${uploadFieldSet(f).short}` : ''}`);
    // The format, on a note line above the header: this file uploads again with no questions
    const fmt = {
      v: 1, name: `${base} (downloaded)`, delimiter: ',', headerLine: 2, splitGroups: false, decimalComma: false,
      columns: Object.fromEntries([[xTitle, { role: 'x', label: xTitle, unit: '' }],
        ...series.map(({ f }, i) => [heads[i], { role: 'value', label: f.label + (sets.length > 1 ? ` · ${uploadFieldSet(f).short}` : ''), unit: unitOf(f) }])]),
      x: { column: xTitle, kind: kind === 'date' ? 'date' : kind === 'row' ? 'row' : 'elapsed', unit: 's', zone: offsetLabel(-new Date().getTimezoneOffset()), zero: false },
      resets: 'join', events: true,
      savedEvents: sets.length === 1 && events.length ? { 0: sets[0].events } : undefined,
    };
    const lines = [[xTitle, ...heads], ...keys.map(x => [x, ...rows.get(x)])];
    saveFile('﻿' + `# garden-upload-format: ${JSON.stringify(fmt)}\r\n` + lines.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n',
             name, 'text/csv;charset=utf-8');
  } else {
    saveFile(JSON.stringify({
      exported: new Date().toISOString(),
      x: { title: xTitle, kind },
      note: kind === 'date' ? "Times are this device's local time when downloaded." : 'x is as plotted.',
      fields: series.map(({ f, points }) => ({ label: f.label, unit: unitOf(f), file: uploadFieldSet(f).name, readings: points })),
      events: events.map(e => ({ file: e.file, name: e.name, x: formatX(uploadFieldSet(fields[0]), e.x),
                                 ...(e.x2 != null ? { to: formatX(uploadFieldSet(fields[0]), e.x2) } : {}), source: e.source })),
    }, null, 1), name, 'application/json');
  }
  showAnalysisStatus(`Downloaded ${count.toLocaleString()} readings from ${series.length} field${series.length > 1 ? 's' : ''} (${name}).`);
}

// ── Switching tabs ────────────────────────────────────────────────────────────

const tabState = {
  garden: null,
  uploads: { selected: (() => { try { return JSON.parse(localStorage.getItem(UPLOAD_SELECTED_KEY)) || []; } catch (e) { return []; } })(),
             colors: [], scatter: ['', ''] },
};

function setAnalysisTab(tab) {
  if (tab === analysisTab) return;
  const xSel = document.getElementById('scatter-x-select');
  const ySel = document.getElementById('scatter-y-select');
  tabState[analysisTab] = { selected: [...tsSelectedFields], colors: [...pickedColors], scatter: [xSel.value, ySel.value] };
  analysisTab = tab;
  try { localStorage.setItem(UPLOAD_TAB_KEY, tab); } catch (e) { /* non-fatal */ }
  const saved = tabState[tab] || { selected: [], colors: [], scatter: ['', ''] };
  tsSelectedFields.clear();
  saved.selected.forEach(id => tsSelectedFields.add(id));
  pickedColors = new Map(saved.colors);
  lastMultiAxis = null;
  uploadView = null;
  uploadPick = null;

  const uploads = tab === 'uploads';
  document.querySelectorAll('.analysis-tab').forEach(b => {
    const on = b.dataset.tab === tab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  });
  document.getElementById('card-analysis').classList.toggle('uploads-tab', uploads);
  for (const id of ['upload-bar', 'upload-range']) document.getElementById(id).hidden = !uploads;
  if (!uploads) { document.getElementById('upload-setup').hidden = true; closeUploadEvents(); }
  else if (uploadEditing) document.getElementById('upload-setup').hidden = false;
  document.getElementById('download-format-btn').hidden = !uploads;
  for (const id of ['mode-dayover-btn', 'mode-gaps-btn']) document.getElementById(id).hidden = uploads;
  if (uploads && (analysisMode === 'dayover' || analysisMode === 'gaps')) setAnalysisMode('timeseries');

  buildFieldPicker();
  if (saved.scatter[0]) xSel.value = saved.scatter[0];
  if (saved.scatter[1]) ySel.value = saved.scatter[1];
  if (typeof Plotly !== 'undefined') Plotly.purge('analysis-plot');
  showAnalysisStatus('');
  if (!uploads) runAnalysisPlot(); else plotUploadsOrHint();
}

async function initUploads() {
  uploadRecords = await loadUploadRecords();
  rebuildUploadSets();
  renderUploadBar();
  let tab = 'garden';
  try { tab = localStorage.getItem(UPLOAD_TAB_KEY) || 'garden'; } catch (e) { /* default */ }
  if (tab === 'uploads') setAnalysisTab('uploads');
}

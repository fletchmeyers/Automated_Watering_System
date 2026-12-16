// ── Analysis panel ───────────────────────────────────────────────────────────
// Separate from the live cards above: no auto-refresh loop, queries /api/data
// directly with node_id + sensor_type + start/end. Two modes:
// time-series (one or more sensor+field lines) and scatter (two sensors
// matched by nearest timestamp, same idea as explore.py's hourly resample
// join, just finer-grained and done client-side).

// What each sensor field is called. A plottable field is one of these on a
// specific node — the same sensor type exists on more than one node, and
// plotting "batt.soc" without a node would blend two different batteries.
const FIELD_DEFS = [
  { type: 's0',   key: 'm',   label: 'Soil 0 · Moisture' },
  { type: 's0',   key: 'tmp', label: 'Soil 0 · Temp' },
  { type: 's1',   key: 'm',   label: 'Soil 1 · Moisture' },
  { type: 's1',   key: 'tmp', label: 'Soil 1 · Temp' },
  { type: 's2',   key: 'm',   label: 'Soil 2 · Moisture' },
  { type: 's2',   key: 'tmp', label: 'Soil 2 · Temp' },
  { type: 'sht',  key: 'tmp', label: 'Ambient Temp' },
  { type: 'sht',  key: 'rh',  label: 'Ambient Humidity' },
  { type: 'uv',   key: 'lux', label: 'Light (lux)' },
  { type: 'uv',   key: 'uvi', label: 'UV Index' },
  { type: 'voc',  key: 'voc', label: 'VOC (raw)' },
  { type: 'batt', key: 'soc', label: 'Lipo %' },
  { type: 'batt', key: 'v',   label: 'Lipo Voltage' },
  { type: 'vbat', key: 'v',   label: 'Board Voltage (vbat)' },
  { type: 'rt',   key: 'tmp', label: 'Radio Temp' },
  // How strongly the node's radio packets reach the Pi (radio_nodes.py's SignalWatch, every 5 min)
  { type: 'sig',  key: 'rssi',    label: 'Radio Signal (dBm)' },
  { type: 'sig',  key: 'weakest', label: 'Radio Signal · Weakest (dBm)' },
  { type: 'pw0',  key: 'ma',  label: 'Battery 0 · Current' },
  { type: 'pw0',  key: 'v',   label: 'Battery 0 · Voltage' },
  { type: 'pw0',  key: 'mw',  label: 'Battery 0 · Wattage' },
  { type: 'pw1',  key: 'ma',  label: 'Battery 1 · Current' },
  { type: 'pw1',  key: 'v',   label: 'Battery 1 · Voltage' },
  { type: 'pw1',  key: 'mw',  label: 'Battery 1 · Wattage' },
  { type: 'pw2',  key: 'ma',  label: 'Battery 2 · Current' },
  { type: 'pw2',  key: 'v',   label: 'Battery 2 · Voltage' },
  { type: 'pw2',  key: 'mw',  label: 'Battery 2 · Wattage' },
  { type: 'pw3',  key: 'ma',  label: 'Battery 3 · Current' },
  { type: 'pw3',  key: 'v',   label: 'Battery 3 · Voltage' },
  { type: 'pw3',  key: 'mw',  label: 'Battery 3 · Wattage' },
  // The Pi's own power, from its Witty Pi UPS (node 0, raspberrypi/pi_power.py)
  { type: 'pipwr', key: 'vout',       label: 'Supply Voltage' },
  { type: 'pipwr', key: 'iout',       label: 'Current (A)' },
  { type: 'pipwr', key: 'vbat',       label: 'Battery Voltage (on battery)' },
  { type: 'pipwr', key: 'on_battery', label: 'On Battery (1 = yes)' },
  { type: 'pipwr', key: 'tmp',        label: 'Witty Pi Temp' },
];

// Eight colors that stay clearly apart on the dark background (no two greens).
const FIELD_COLORS = ['#39d0c4', '#58a6ff', '#bc8cff', '#d29922', '#3fb950', '#f85149', '#ff9bce', '#c9d1d9'];

// Field ids are "<node>.<sensor_type>.<key>", e.g. "2.batt.soc".
function makeField(node, def) {
  return { ...def, node: Number(node), def: def.index ?? FIELD_DEFS.indexOf(def), id: `${node}.${def.type}.${def.key}` };
}

// A field FIELD_DEFS has no entry for (a fourth soil sensor, the M0's old
// "soil", a key added to a packet later...): made up from its type and key,
// so whatever a node logs can be plotted. Kept, so its index (and color)
// stays the same between rebuilds.
const extraFieldDefs = new Map();
function fieldDefFor(type, key) {
  const known = FIELD_DEFS.find(d => d.type === type && d.key === key);
  if (known) return known;
  const id = `${type}.${key}`;
  if (!extraFieldDefs.has(id)) {
    const label = type === 'pipwr' ? sensorKeyName(key) : `${sensorTypeName(type)} · ${sensorKeyName(key)}`;
    extraFieldDefs.set(id, { type, key, label, index: FIELD_DEFS.length + extraFieldDefs.size });
  }
  return extraFieldDefs.get(id);
}

// Where a field goes in its node's row: beside the fields of its own sensor,
// or for a new sensor beside its kind (soil, power monitors), else at the end
function fieldOrder(def) {
  const last = re => FIELD_DEFS.reduce((at, d, i) => re.test(d.type) ? i : at, -1);
  let typeRank = FIELD_DEFS.findIndex(d => d.type === def.type);
  if (typeRank < 0) {
    typeRank = /^(s\d+|soil)$/.test(def.type) ? last(/^s\d+$/) + 0.5
      : /^pw\d+$/.test(def.type) ? last(/^pw\d+$/) + 0.5 : FIELD_DEFS.length;
  }
  const keyRank = FIELD_DEFS.indexOf(def);
  return [typeRank, keyRank < 0 ? FIELD_DEFS.length : keyRank];
}

// The fields currently offered in the pickers — rebuilt by buildFieldPicker().
let analysisFields = [];

function fieldById(id) { return analysisFields.find(f => f.id === id); }

// A field only gets a color once it's picked: the first of FIELD_COLORS no
// other picked field is using (or the color the user chose for it before).
// Picking or dropping another field never changes a color already given, so
// a line keeps its color while the selection changes. A picked field's
// swatch opens a color picker; that choice is kept in this browser.
// Swatch, line, axis and legend always agree.
const FIELD_COLORS_KEY = 'gardenAnalysisFieldColors';
let chosenFieldColors = (function () {
  try { return JSON.parse(localStorage.getItem(FIELD_COLORS_KEY)) || {}; } catch (e) { return {}; }
})();
let pickedColors = new Map();   // field id -> color, for the picked fields

// For a field picked in a dropdown (scatter, day/day) rather than a chip.
function baseFieldColor(f) {
  if (f.upload) { const set = uploadFieldSet(f); const shades = uploadShades(set ? set.color : UPLOAD_COLORS[0]); return shades[f.def % shades.length]; }
  return FIELD_COLORS[(f.def + f.node * 3) % FIELD_COLORS.length];
}

function fieldColor(f) { return pickedColors.get(f.id) || chosenFieldColors[f.id] || baseFieldColor(f); }

// Give every picked field without a color one; drop colors of fields no
// longer picked.
function assignCheckedColors() {
  for (const id of [...pickedColors.keys()]) if (!tsSelectedFields.has(id)) pickedColors.delete(id);
  for (const f of analysisFields) {
    if (!tsSelectedFields.has(f.id) || pickedColors.has(f.id)) continue;
    const used = new Set(pickedColors.values());
    // An uploaded file's fields take shades of the file's color
    const color = chosenFieldColors[f.id] || (f.upload ? uploadFieldColor(f, used) : null)
      || FIELD_COLORS.find(c => !used.has(c)) || FIELD_COLORS[pickedColors.size % FIELD_COLORS.length];
    pickedColors.set(f.id, color);
  }
  document.querySelectorAll('.field-chip').forEach(chip => {
    const f = fieldById(chip.dataset.field);
    if (!f) return;
    const color = pickedColors.get(f.id);
    chip.style.setProperty('--field-color', color || 'transparent');
    const picker = chip.querySelector('.swatch-picker');
    if (picker && color) picker.value = color;
  });
}

function setFieldColor(id, color) {
  pickedColors.set(id, color);
  chosenFieldColors[id] = color;
  try { localStorage.setItem(FIELD_COLORS_KEY, JSON.stringify(chosenFieldColors)); } catch (e) { /* non-fatal */ }
  assignCheckedColors();
  if (lastMultiAxis && analysisMode !== 'correlation' && analysisMode !== 'gaps') runAnalysisPlot();
}

function clearFields() {
  tsSelectedFields.clear();
  if (analysisTab === 'uploads') saveUploadSelection();
  document.querySelectorAll('.field-chip').forEach(chip => {
    chip.classList.remove('checked');
    const box = chip.querySelector('input[type="checkbox"]');
    if (box) box.checked = false;
  });
  assignCheckedColors();
  updateShareAxesBtn();
  if (analysisTab === 'garden') markFieldCoverage();
}

// Every field whose raw key is "tmp" is a temperature reading (soil ×3,
// ambient, radio module) and is affected by the °C/°F toggle. `useFahrenheit`,
// `celsiusToFahrenheit`, and `formatTemp` come from dashboard.js, loaded
// first — same page scope, no module system here.
function isTempField(f) { return f.key === 'tmp'; }

// Chip/dropdown/axis/legend label for a field, with the current unit made
// explicit for temperature fields so a plot never shows a bare number that
// could be either °C or °F depending on what was clicked when it was drawn.
function chipLabel(f) {
  if (f.upload && !isTempField(f)) return f.unit ? `${f.label} (${f.unit})` : f.label;
  return isTempField(f) ? `${f.label} (${useFahrenheit ? '°F' : '°C'})` : f.label;
}

// Everywhere outside the per-node checkbox rows (dropdowns, axes, legends)
// the node has to be in the label itself.
function fieldLabel(f) {
  if (f.upload) return `${chipLabel(f)} · ${(uploadFieldSet(f) || { short: '?' }).short}`;
  return `${chipLabel(f)} · ${nodeInfo(f.node).short}`;
}

// Converts a temperature field's extracted y-values to the active display
// unit; passes everything else through unchanged. Applied once, right after
// extractPoints(), so every downstream computation (smoothing, regression,
// rate-of-change) operates on already-converted values and its output lands
// in the right unit for free — e.g. a trend slope on a Fahrenheit-converted
// series comes out in °F/day without any extra handling.
function convertForField(f, ys) {
  return isTempField(f) && useFahrenheit ? ys.map(celsiusToFahrenheit) : ys;
}

// Which (node, sensor_type, key) combinations have ever actually logged a
// row — used to offer only fields each node really has (the M0 has no soil
// sensors, pw3 was never wired up, ...). null = not yet fetched, or the
// fetch failed; in that case we fail open and offer every field on every
// configured node rather than hiding things incorrectly.
let availableFieldKeys = null;

async function fetchAvailableFields() {
  try {
    const resp = await fetch(`${API_BASE}/api/available_fields`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (data.status !== 'ok') throw new Error(data.error || 'unknown API error');
    // An API from before node_id was added can't say which node has what.
    if (data.fields.some(f => f.node_id == null)) throw new Error('response has no node_id');
    availableFieldKeys = new Set(data.fields.map(f => `${f.node_id}.${f.sensor_type}.${f.key}`));
  } catch (e) {
    console.warn('[analysis] /api/available_fields failed, showing all fields', e);
    availableFieldKeys = null;
  }
}

// ── Which fields have readings in the time window ─────────────────────────────
// /api/field_coverage says which fields have a reading in the window (and, up
// to two days, in how many clock hours). Fields without one are greyed out in
// the pickers; the default fields are ones that covered the last day. null =
// not known (an older Pi, or the request failed): nothing is greyed out.
let fieldCoverage = null;     // Map field id -> { has, hours }
let coverageFor = '';         // the window fieldCoverage is for
let coverageRequest = 0;

// The Garden tab's window, as runAnalysisPlot reads it ([start, null] = up to now)
function gardenWindow() {
  return [inputToIso(document.getElementById('range-start').value),
          liveData ? null : inputToIso(document.getElementById('range-end').value)];
}

async function updateFieldCoverage() {
  const [start, end] = gardenWindow();
  if (!start) return;
  const key = `${start}|${end || ''}`;
  if (key === coverageFor) { markFieldCoverage(); return; }
  const request = ++coverageRequest;
  let coverage = null;
  try {
    const params = new URLSearchParams({ start });
    if (end) params.set('end', end);
    const resp = await fetch(`${API_BASE}/api/field_coverage?${params.toString()}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (data.status !== 'ok') throw new Error(data.error || 'unknown API error');
    coverage = new Map(data.fields.map(f => [`${f.node_id}.${f.sensor_type}.${f.key}`, f]));
  } catch (e) {
    console.warn('[analysis] /api/field_coverage failed, nothing greyed out', e);
  }
  if (request !== coverageRequest) return;   // a newer window was asked for meanwhile
  fieldCoverage = coverage;
  coverageFor = coverage ? key : '';
  markFieldCoverage();
}

// false only when the window is known to have no reading for the field
function fieldHasData(id) {
  if (!fieldCoverage) return true;
  const c = fieldCoverage.get(id);
  return !!(c && c.has);
}

// Nodes whose fields without data are shown (each node's switch; remembered
// in this browser). Hidden by default; a ticked one always shows, so it can
// be unticked.
const SHOW_EMPTY_KEY = 'gardenAnalysisShowEmptyFields';
const showEmptyNodes = (() => {
  try { return new Set(JSON.parse(localStorage.getItem(SHOW_EMPTY_KEY)) || []); } catch (e) { return new Set(); }
})();

function setShowEmptyFields(node, show) {
  if (show) showEmptyNodes.add(String(node)); else showEmptyNodes.delete(String(node));
  try { localStorage.setItem(SHOW_EMPTY_KEY, JSON.stringify([...showEmptyNodes])); } catch (e) { /* non-fatal */ }
  markFieldCoverage();
}

function markFieldCoverage() {
  if (analysisTab !== 'garden') return;
  const note = 'No readings in this time window';
  document.querySelectorAll('#ts-field-picker .field-group[data-node]').forEach(group => {
    const toggle = group.querySelector('.empty-toggle');
    const chips = [...group.querySelectorAll('.field-chip')];
    // the picker's own order (from before any were moved to the end)
    chips.forEach((chip, i) => { if (chip.dataset.order == null) chip.dataset.order = i; });
    chips.sort((a, b) => a.dataset.order - b.dataset.order);
    const empty = chips.filter(chip => !fieldHasData(chip.dataset.field));
    const show = showEmptyNodes.has(group.dataset.node);
    // with data first, then the switch, then the ones without
    for (const chip of chips) {
      const none = empty.includes(chip);
      chip.classList.toggle('no-data', none);
      if (none) chip.title = note; else chip.removeAttribute('title');
      chip.hidden = none && !show && !chip.classList.contains('checked');
      if (none) group.appendChild(chip); else group.insertBefore(chip, toggle);
    }
    toggle.hidden = !empty.length;
    toggle.querySelector('input').checked = show;
    toggle.title = show ? 'Hide the fields with no readings in this time window'
      : 'Show the fields with no readings in this time window (greyed out, at the end)';
    toggle.querySelector('.empty-toggle-text').textContent =
      `${empty.length} without data`;
  });
  for (const id of ['scatter-x-select', 'scatter-y-select', 'dayover-field-select']) {
    document.querySelectorAll(`#${id} option`).forEach(opt => {
      const none = !fieldHasData(opt.value);
      opt.classList.toggle('no-data', none);
      opt.textContent = opt.textContent.replace(/ \(no data\)$/, '') + (none ? ' (no data)' : '');
    });
  }
}

// The fields picked when the page opens: two that have readings in nearly
// every hour of the last day (the window opens on 24h), from different
// sensors where possible, in FIELD_DEFS order (soil, then ambient, light...).
// Without coverage (an older Pi), the built-in defaults stay.
const DEFAULT_FIELD_COUNT = 2;
const GOOD_COVERAGE_HOURS = 22;   // of the 24 (25 clock hours touched)

function pickDefaultFields() {
  if (!fieldCoverage) return;
  const hours = f => (fieldCoverage.get(f.id) || {}).hours || 0;
  const fields = visibleAnalysisFields().sort((a, b) => a.def - b.def || a.node - b.node);
  let pool = fields.filter(f => hours(f) >= GOOD_COVERAGE_HOURS);
  // nothing that steady: the best covered ones there are
  if (!pool.length) pool = fields.filter(f => hours(f) > 0).sort((a, b) => hours(b) - hours(a));
  const picked = [];
  for (const f of pool) {
    if (picked.length < DEFAULT_FIELD_COUNT && !picked.some(p => seriesKey(p) === seriesKey(f))) picked.push(f);
  }
  for (const f of pool) {   // only one sensor qualifies: two of its fields
    if (picked.length < DEFAULT_FIELD_COUNT && !picked.includes(f)) picked.push(f);
  }
  if (!picked.length) return;
  tsSelectedFields.clear();
  picked.forEach(f => tsSelectedFields.add(f.id));
}

function visibleAnalysisFields() {
  if (analysisTab === 'uploads') return uploadFields();
  // Not known which fields have data (an old Pi, or the request failed):
  // every listed field on every node
  if (!availableFieldKeys) return knownNodeIds().flatMap(node => FIELD_DEFS.map(def => makeField(node, def)));
  // Otherwise every field any node has logged, listed or not
  const keys = [...availableFieldKeys].map(k => k.split('.'));
  const fields = [];
  for (const node of knownNodeIds(keys.map(k => k[0]))) {
    const defs = keys.filter(k => Number(k[0]) === node).map(([, type, key]) => fieldDefFor(type, key));
    defs.sort((a, b) => {
      const [ta, ka] = fieldOrder(a), [tb, kb] = fieldOrder(b);
      return ta - tb || bySlot(a.type, b.type) || ka - kb || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    });
    fields.push(...defs.map(def => makeField(node, def)));
  }
  return fields;
}

// One entry per mode: what it shows, why it's useful, a concrete example
// tailored to this system's actual sensors, and (optionally) a link for
// anyone who wants the underlying stats concept explained properly rather
// than my paraphrase of it.
const MODE_INFO = {
  timeseries: {
    description: 'Plots one or more sensor fields against time. Turn on the smoothed overlay to see the underlying trend through noisy raw readings.',
    example: 'Soil 0 vs Soil 2 moisture, to see how far apart the two probes have drifted lately.',
    link: { text: 'Moving average', url: 'https://en.wikipedia.org/wiki/Moving_average' },
  },
  scatter: {
    description: 'Plots one field against another, pairing readings by nearest timestamp, to see whether two measurements move together.',
    example: 'Light (lux) on X, Lipo Voltage on Y — sunny stretches should show the battery charging faster.',
    link: { text: 'Correlation', url: 'https://en.wikipedia.org/wiki/Correlation' },
  },
  dayover: {
    description: "Overlays each day's readings on a shared 24-hour clock, so the daily rhythm shows up on its own instead of blending into the noise of a longer range. Click a day in the legend to isolate it and fade the rest; click it again to restore the normal fade.",
    example: 'Light (lux) over the last week, to see how consistent each day\'s sunlight curve actually is.',
    link: { text: 'Circadian rhythm (related concept)', url: 'https://en.wikipedia.org/wiki/Circadian_rhythm' },
  },
  trend: {
    description: "Fits a straight line through each field to estimate whether it's drifting up or down over the selected range. R² (0 to 1) is a rough measure of how well that line actually fits — low values mean the field isn't really trending, just noisy.",
    example: "Lipo % over the last 30 days, to check whether the battery's overall charge is holding steady or slowly declining.",
    link: { text: 'Simple linear regression', url: 'https://en.wikipedia.org/wiki/Simple_linear_regression' },
  },
  rate: {
    description: 'Turns each field into its rate of change per minute. Step changes and short spikes are far easier to spot here than in the raw values.',
    example: 'Soil 2 moisture after a rain or watering event — the spike shows up immediately instead of blending into the noise.',
    link: { text: 'Derivative', url: 'https://en.wikipedia.org/wiki/Derivative' },
  },
  correlation: {
    description: 'Shows how strongly every pair of selected fields moves together, from -1 (opposite directions) through 0 (unrelated) to +1 (same direction), using the same nearest-timestamp pairing as Scatter.',
    example: 'Select Ambient Temp, Ambient Humidity, VOC, and Light together — a good first look at which readings actually move together versus just being noisy at the same time.',
    link: { text: 'Pearson correlation coefficient', url: 'https://en.wikipedia.org/wiki/Pearson_correlation_coefficient' },
  },
  gaps: {
    description: "Shows when each selected field has and hasn't logged data, bucketed across the selected range, so outages and dropped connections are visible directly instead of inferred from packet counts.",
    example: "Select Soil 0 alongside Soil 1 or Soil 2 — the known loose I2C connection on Soil 0 should show up as a scattered, inconsistent row next to the steadier ones.",
    link: { text: 'Missing data', url: 'https://en.wikipedia.org/wiki/Missing_data' },
  },
};

function renderModeInfo(mode) {
  const info = MODE_INFO[mode];
  const el = document.getElementById('mode-info');
  if (!info) { el.innerHTML = ''; return; }
  el.innerHTML = `
    <p class="mode-info-desc">${info.description}</p>
    ${info.example ? `<p class="mode-info-example"><strong>Try:</strong> ${info.example}</p>` : ''}
    ${info.link ? `<a class="mode-info-link" href="${info.link.url}" target="_blank" rel="noopener">${info.link.text} ↗</a>` : ''}
  `;
}

let analysisMode = 'timeseries';
// Garden (the Pi's readings) or Uploads (files from this device: upload.js)
let analysisTab = 'garden';
// Default selection chosen for the exact soil s0/s2 gap this panel exists to help chase.
const tsSelectedFields = new Set(['1.s0.m', '1.s2.m']);

// Smoothing is a simple centered moving average over N *points*, not N
// minutes — readings aren't on a fixed time grid, so an index-based window
// is simpler than a time-based one and good enough for "make the noise
// readable." Revisit if a field's poll interval changes a lot mid-range.
const SMOOTHING_WINDOW = 9;

// Smoothed on and raw off by default: the smoothed line reads cleanly, and
// raw (the real, noisier readings) can be turned on underneath it.
// Independent toggles, not a mode swap, since seeing both at once is useful.
let showRawData = false;
let showSmoothedData = true;

function setAnalysisMode(mode) {
  analysisMode = mode;
  document.getElementById('mode-timeseries-btn').classList.toggle('active', mode === 'timeseries');
  document.getElementById('mode-scatter-btn').classList.toggle('active', mode === 'scatter');
  document.getElementById('mode-dayover-btn').classList.toggle('active', mode === 'dayover');
  document.getElementById('mode-trend-btn').classList.toggle('active', mode === 'trend');
  document.getElementById('mode-rate-btn').classList.toggle('active', mode === 'rate');
  document.getElementById('mode-correlation-btn').classList.toggle('active', mode === 'correlation');
  document.getElementById('mode-gaps-btn').classList.toggle('active', mode === 'gaps');

  // Trend, rate-of-change, correlation, and gaps all operate on the same
  // multi-field checkbox selection as time-series (they're different lenses
  // on the same selected fields), so they share its picker instead of each
  // getting their own.
  const usesFieldPicker = mode === 'timeseries' || mode === 'trend' || mode === 'rate'
    || mode === 'correlation' || mode === 'gaps';
  document.getElementById('ts-field-picker').style.display = usesFieldPicker ? 'flex' : 'none';
  // Raw/Smoothed are time-series only; Shared axes (and Zoom, on a phone)
  // apply to every multi-axis mode.
  const multiAxis = mode === 'timeseries' || mode === 'trend' || mode === 'rate';
  document.getElementById('ts-overlay-toggle').style.display = multiAxis ? 'flex' : 'none';
  document.getElementById('share-axes-btn').style.display = multiAxis ? '' : 'none';
  document.getElementById('clear-fields-btn').style.display = usesFieldPicker ? '' : 'none';
  updateShareAxesBtn();
  for (const id of ['raw-toggle-btn', 'smoothed-toggle-btn']) {
    document.getElementById(id).style.display = mode === 'timeseries' ? '' : 'none';
  }
  document.getElementById('scatter-field-picker').style.display = mode === 'scatter' ? 'flex' : 'none';
  document.getElementById('dayover-field-picker').style.display = mode === 'dayover' ? 'flex' : 'none';

  renderModeInfo(mode);
}

function swapScatterFields() {
  const xSel = document.getElementById('scatter-x-select');
  const ySel = document.getElementById('scatter-y-select');
  const tmp = xSel.value;
  xSel.value = ySel.value;
  ySel.value = tmp;
  if (analysisMode === 'scatter') runAnalysisPlot();
}

function toggleOverlay(which) {
  if (which === 'raw') showRawData = !showRawData;
  else showSmoothedData = !showSmoothedData;
  document.getElementById('raw-toggle-btn').classList.toggle('active', showRawData);
  document.getElementById('smoothed-toggle-btn').classList.toggle('active', showSmoothedData);
  if (analysisMode === 'timeseries') runAnalysisPlot();
}

// Centered simple moving average. Edges use whatever window is available
// (e.g. point 0 only averages itself + the next `half`) rather than padding
// or dropping them, so the smoothed line still spans the full range.
function movingAverage(ys, window) {
  const half = Math.floor(window / 2);
  const out = new Array(ys.length);
  for (let i = 0; i < ys.length; i++) {
    let sum = 0, count = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(ys.length - 1, i + half); j++) {
      sum += ys[j];
      count++;
    }
    out[i] = sum / count;
  }
  return out;
}

function toggleField(id, checked) {
  if (checked && analysisTab === 'uploads') uploadBeforeToggle(id);
  if (checked) tsSelectedFields.add(id); else tsSelectedFields.delete(id);
  if (analysisTab === 'uploads') saveUploadSelection();
  const chip = document.querySelector(`.field-chip[data-field="${id}"]`);
  if (chip) chip.classList.toggle('checked', checked);
  assignCheckedColors();
  updateShareAxesBtn();
  if (!checked && analysisTab === 'garden') markFieldCoverage();   // an unticked field without data may hide
}

function buildFieldPicker() {
  if (analysisTab === 'uploads') return buildUploadPicker();
  const fields = visibleAnalysisFields();
  analysisFields = fields;
  // A field that was checked (e.g. from a saved default) but turns out to have
  // no data shouldn't silently stay "selected" with no checkbox to uncheck it.
  [...tsSelectedFields].forEach(id => { if (!fields.some(f => f.id === id)) tsSelectedFields.delete(id); });
  assignCheckedColors();

  // One row per node, tinted in that node's color.
  const wrap = document.getElementById('ts-field-picker');
  const nodes = [...new Set(fields.map(f => f.node))];
  wrap.innerHTML = nodes.map(node => {
    const info = nodeInfo(node);
    // The swatch (a picked field's color, which opens a color picker) sits
    // outside the label so clicking it doesn't also untick the field.
    const chips = fields.filter(f => f.node === node).map(f => {
      const checked = tsSelectedFields.has(f.id);
      const color = pickedColors.get(f.id);
      return `<span class="field-chip${checked ? ' checked' : ''}" style="--field-color:${color || 'transparent'}" data-field="${f.id}">
        <label>
          <input type="checkbox" ${checked ? 'checked' : ''} onchange="toggleField('${f.id}', this.checked)">
          ${chipLabel(f)}
        </label>
        <input type="color" class="swatch-picker" value="${color || '#888888'}" title="Change this line's color"
               onchange="setFieldColor('${f.id}', this.value)">
      </span>`;
    }).join('');
    // The switch for this node's fields without data (markFieldCoverage
    // shows it, and moves those fields after it, once coverage is known)
    return `<div class="field-group" style="--node-color:${info.color}" data-node="${node}">
      <span class="field-group-name">${info.name}</span>${chips}
      <label class="empty-toggle" hidden>
        <input type="checkbox" role="switch" onchange="setShowEmptyFields(${node}, this.checked)">
        <span class="empty-toggle-text"></span>
      </label>
    </div>`;
  }).join('');
  updateShareAxesBtn();

  const opts = fields.map(f => `<option value="${f.id}">${fieldLabel(f)}</option>`).join('');
  const xSel = document.getElementById('scatter-x-select');
  const ySel = document.getElementById('scatter-y-select');
  xSel.innerHTML = opts;
  ySel.innerHTML = opts;
  // Defaults toward the "soil moisture vs UV" comparison that motivated
  // scatter mode in the first place — falling back to the picked fields (or
  // whatever's first) if either has no readings in the window.
  const withData = fields.filter(f => fieldHasData(f.id));
  const picked = withData.filter(f => tsSelectedFields.has(f.id));
  const prefer = (id, avoid = null) => withData.some(f => f.id === id) && id !== avoid ? id
    : ([...picked, ...withData].find(f => f.id !== avoid)?.id ?? fields[0]?.id ?? '');
  xSel.value = prefer('1.s2.m');
  ySel.value = prefer('1.uv.lux', xSel.value);

  // Day-over-day defaults to lux — a diurnal cycle is exactly the pattern
  // this view exists to show off, and it makes a good first impression.
  const dayoverSel = document.getElementById('dayover-field-select');
  dayoverSel.innerHTML = opts;
  dayoverSel.value = prefer('1.uv.lux');
  markFieldCoverage();
}

// ── Time range: presets + custom, same fetch either way ───────────────────────

const PRESETS = [
  { label: '1h',  minutes: 60 },
  { label: '6h',  minutes: 360 },
  { label: '24h', minutes: 1440 },
  { label: '3d',  minutes: 4320 },
  { label: '7d',  minutes: 10080 },
  { label: '30d', minutes: 43200 },
];

function toLocalInputValue(date) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function applyPreset(minutes, btn) {
  const end = new Date(piNowMs());   // readings are stamped in the Pi's time
  const start = new Date(end.getTime() - minutes * 60000);
  document.getElementById('range-start').value = toLocalInputValue(start);
  document.getElementById('range-end').value = toLocalInputValue(end);
  document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  const coverage = analysisTab === 'garden' ? updateFieldCoverage() : Promise.resolve();
  if (liveData && btn) runAnalysisPlot();
  return coverage;
}

// ── Refresh window and Live data ──────────────────────────────────────────────

// How long the window is: the picked preset's, or the custom range's.
function windowMinutes() {
  const preset = document.querySelector('.preset-btn.active');
  if (preset) return parseInt(preset.dataset.minutes, 10);
  const start = new Date(document.getElementById('range-start').value);
  const end = new Date(document.getElementById('range-end').value);
  const minutes = Math.round((end - start) / 60000);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 1440;
}

// Move the window up to now, keeping its length, and plot it again.
function refreshWindow() {
  const end = new Date(piNowMs());
  document.getElementById('range-start').value = toLocalInputValue(new Date(end - windowMinutes() * 60000));
  document.getElementById('range-end').value = toLocalInputValue(end);
  return runAnalysisPlot();
}

// Live data: the window always ends now, and the plot is redrawn whenever
// the dashboard's 10 s refresh brings a new reading for a plotted field
// (onLivePackets, called from dashboard.js). Only the new readings are
// fetched each time (fetchForFields keeps the rest).
let liveData = false;
let fetchIncrementally = false;   // set during a live update: see fetchForFields

function setLiveData(on) {
  liveData = on;
  const radio = document.querySelector(`input[name="range-mode"][value="${on ? 'live' : 'window'}"]`);
  if (radio) radio.checked = true;
  document.getElementById('range-end').disabled = on;
  document.getElementById('card-analysis').classList.toggle('live-data', on);
  if (on) refreshWindow();
}

// The fields the current mode would plot.
function plottedFields() {
  if (analysisMode === 'scatter') {
    return ['scatter-x-select', 'scatter-y-select'].map(id => fieldById(document.getElementById(id).value));
  }
  if (analysisMode === 'dayover') return [fieldById(document.getElementById('dayover-field-select').value)];
  return visibleAnalysisFields().filter(f => tsSelectedFields.has(f.id));
}

let liveUpdating = false;
async function onLivePackets(packets) {
  if (!liveData || liveUpdating || !packets.length || analysisTab !== 'garden') return;
  const plotted = new Set(plottedFields().filter(Boolean).map(seriesKey));
  if (!packets.some(p => plotted.has(`${p.n}.${p.t}`))) return;
  liveUpdating = true;
  fetchIncrementally = true;
  try {
    await refreshWindow();
  } finally {
    fetchIncrementally = false;
    liveUpdating = false;
  }
}

function buildPresetButtons() {
  const wrap = document.getElementById('preset-btns');
  wrap.innerHTML = PRESETS.map(p =>
    `<button type="button" class="preset-btn" data-minutes="${p.minutes}">${p.label}</button>`
  ).join('');
  wrap.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => applyPreset(parseInt(btn.dataset.minutes, 10), btn));
  });
}

// datetime-local inputs give "YYYY-MM-DDTHH:MM" with no seconds/timezone —
// treated as local time throughout, matching the Pi's ts strings (already
// local per the earlier `datetime()` + 'localtime' DB fix).
function inputToIso(value) {
  if (!value) return null;
  return value.length === 16 ? `${value}:00` : value;
}

// ── Data fetching ─────────────────────────────────────────────────────────────

async function fetchSeries(sensorType, start, end, nodeId) {
  const params = new URLSearchParams({ sensor_type: sensorType, node_id: nodeId });
  if (start) params.set('start', start);
  if (end) params.set('end', end);
  const resp = await fetch(`${API_BASE}/api/data?${params.toString()}`);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  if (data.status !== 'ok') throw new Error(data.error || 'unknown API error');
  return withKnownTs(data.packets); // same "unknown"-ts filter as the live cards
}

// One fetch per distinct (node, sensor_type), shared by every field that
// needs it (e.g. s0.m and s0.tmp on the same node come from one request).
function seriesKey(f) { return f.upload ? f.id : `${f.node}.${f.type}`; }

// Each series fetched for a window ending now, kept so a live update only
// asks for readings newer than its last one: { start, packets }.
const liveSeries = new Map();

async function fetchForFields(fields, start, end) {
  if (analysisTab === 'uploads') return uploadPackets(fields, start, end);
  const packets = {};
  const needed = [...new Map(fields.map(f => [seriesKey(f), f])).values()];
  await Promise.all(needed.map(async f => {
    const key = seriesKey(f);
    const kept = liveSeries.get(key);
    if (fetchIncrementally && end == null && kept && kept.packets.length && start >= kept.start) {
      const last = kept.packets[kept.packets.length - 1].ts;
      const fresh = (await fetchSeries(f.type, last, null, f.node)).filter(p => p.ts > last);
      kept.packets = kept.packets.concat(fresh).filter(p => p.ts >= start);
      kept.start = start;
      packets[key] = kept.packets;
      return;
    }
    packets[key] = await fetchSeries(f.type, start, end, f.node);
    if (end == null) liveSeries.set(key, { start, packets: packets[key] });
  }));
  return packets;
}

function extractPoints(packets, key) {
  if (packets && packets.uploaded) return { xs: packets.xs, ys: packets.ys };   // an uploaded file's, already apart
  // packets already ts-ascending, courtesy of /api/data's ORDER BY ts ASC.
  const xs = [], ys = [];
  for (const p of packets) {
    if (key in p) {
      xs.push(p.ts.replace('T', ' '));
      ys.push(p[key]);
    }
  }
  return { xs, ys };
}

// Nearest-timestamp alignment for scatter mode — same idea as explore.py's
// hourly resample-and-join, just finer-grained and done client-side. Two
// sorted series, walk B's pointer forward only as long as doing so gets
// closer to A's current timestamp; skip pairs beyond a sanity tolerance.
function nearestJoin(aXs, aYs, bXs, bYs, toleranceMs = 15 * 60 * 1000) {
  const bTimes = bXs.map(t => new Date(t).getTime());
  const pairedX = [], pairedY = [];
  let bi = 0;
  for (let i = 0; i < aXs.length; i++) {
    const at = new Date(aXs[i]).getTime();
    while (bi < bTimes.length - 1 && Math.abs(bTimes[bi + 1] - at) <= Math.abs(bTimes[bi] - at)) bi++;
    if (bTimes.length && Math.abs(bTimes[bi] - at) <= toleranceMs) {
      pairedX.push(aYs[i]);
      pairedY.push(bYs[bi]);
    }
  }
  return { pairedX, pairedY };
}

// ── Plotting ──────────────────────────────────────────────────────────────────

// Plotly (~3.5 MB) is only used here, so it isn't a <script> tag that holds up
// the rest of the page: it starts downloading once the page has loaded (see
// index.html), and anything that plots waits for it. A failed download (offline,
// CDN down) is tried again on the next plot.
const PLOTLY_URL = 'https://cdn.plot.ly/plotly-2.35.2.min.js';
let plotlyLoading = null;

function loadPlotly() {
  if (typeof Plotly !== 'undefined') return Promise.resolve();
  if (!plotlyLoading) {
    plotlyLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = PLOTLY_URL;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        s.remove();
        plotlyLoading = null;   // let the next plot try again
        reject(new Error("couldn't load the plotting library (Plotly). Offline? Press Plot to try again"));
      };
      document.head.appendChild(s);
    });
  }
  return plotlyLoading;
}

const PLOTLY_LAYOUT_BASE = {
  paper_bgcolor: 'transparent',
  plot_bgcolor: 'transparent',
  font: { family: 'IBM Plex Mono, monospace', size: 11, color: '#8b949e' },
  margin: { l: 50, r: 20, t: 20, b: 40 },
  xaxis: { gridcolor: '#21262d', linecolor: '#30363d', zerolinecolor: '#30363d', automargin: true },
  yaxis: { gridcolor: '#21262d', linecolor: '#30363d', zerolinecolor: '#30363d', automargin: true },
  // Above the plot, left-aligned: closer to the lines than the old spot below the x axis.
  legend: { orientation: 'h', x: 0, xanchor: 'left', y: 1.02, yanchor: 'bottom' },
};

function showAnalysisStatus(msg, level = false) {
  const el = document.getElementById('analysis-status');
  if (!msg) { el.style.display = 'none'; el.classList.remove('error', 'warn'); return; }
  el.style.display = 'block';
  el.textContent = msg;
  // `level` accepts the legacy boolean (true = error) alongside 'warn', so
  // every existing call site keeps working unchanged.
  el.classList.toggle('error', level === true || level === 'error');
  el.classList.toggle('warn', level === 'warn');
}

async function runAnalysisPlot() {
  const btn = document.getElementById('plot-btn');
  const uploads = analysisTab === 'uploads';
  // Uploads: the range boxes, in the file's own x (empty = all of it)
  const [start, end] = uploads ? uploadRange()
    : [inputToIso(document.getElementById('range-start').value),
       liveData ? null : inputToIso(document.getElementById('range-end').value)];   // live: up to now
  if (uploads) uploadView = null;
  // the greyed-out fields follow the window (not on every live update)
  else if (!fetchIncrementally) updateFieldCoverage();

  btn.disabled = true;
  if (!fetchIncrementally) showAnalysisStatus('loading...');   // a live update shouldn't flicker
  lastMultiAxis = null;   // set again by plotMultiAxis() if this mode uses it

  try {
    if (typeof Plotly === 'undefined') {
      if (fetchIncrementally) showAnalysisStatus('loading...');
      await loadPlotly();
    }
    if (analysisMode === 'timeseries') {
      await plotTimeSeries(start, end);
    } else if (analysisMode === 'scatter') {
      await plotScatter(start, end);
    } else if (analysisMode === 'dayover') {
      await plotDayOverDay(start, end);
    } else if (analysisMode === 'trend') {
      await plotTrend(start, end);
    } else if (analysisMode === 'rate') {
      await plotRateOfChange(start, end);
    } else if (analysisMode === 'correlation') {
      await plotCorrelation(start, end);
    } else {
      await plotDataGaps(start, end);
    }
  } catch (e) {
    console.error('analysis plot failed', e);
    showAnalysisStatus(`error: ${e.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

// ── Download ──────────────────────────────────────────────────────────────────
// The plotted fields over the plotted window, as the Pi stored them: every
// reading, not smoothed, with temperatures in the unit picked at the top of
// the page. Times are the Pi's (its local time, like everywhere on the page).
//   CSV: a row per time, a column per field, for a spreadsheet. Fields read
//        at different moments leave the other columns blank on that row.
//   JSON: each field's readings as [time, value] pairs, for a script.

function toggleDownloadMenu(open) {
  const menu = document.getElementById('download-menu');
  const btn = document.getElementById('download-btn');
  const show = open ?? menu.hidden;
  menu.hidden = !show;
  btn.setAttribute('aria-expanded', String(show));
  if (show) {
    // It hangs left from the button's right edge; where the row has wrapped
    // the button to the left of the screen (phones), hang it right instead
    menu.classList.remove('hang-right');
    if (menu.getBoundingClientRect().left < 4) menu.classList.add('hang-right');
  }
}

document.addEventListener('click', e => {
  if (!e.target.closest('.download-wrap')) toggleDownloadMenu(false);
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') toggleDownloadMenu(false);
});

function downloadUnit(f) {
  if (isTempField(f)) return useFahrenheit ? '°F' : '°C';
  const m = /\(([^)]+)\)/.exec(UNIT_TITLES[f.key] || f.label);
  return m ? m[1] : '';
}

function csvCell(value) {
  const s = String(value ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function analysisCsv(series) {
  const rows = new Map();   // time -> a value per field
  series.forEach(({ points }, i) => {
    for (const [ts, v] of points) {
      if (!rows.has(ts)) rows.set(ts, new Array(series.length).fill(''));
      rows.get(ts)[i] = v;
    }
  });
  // The Pi's offset from UTC in the heading, so the file uploads again at the right moment
  const head = [`time (Pi, ${piUtcOffsetLabel()})`, ...series.map(({ f }) => fieldLabel(f))];
  const lines = [head, ...[...rows.keys()].sort().map(ts => [ts.replace('T', ' '), ...rows.get(ts)])];
  // The byte-order mark tells Excel it's UTF-8, so "°C" and "·" come out right
  return '\ufeff' + lines.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function analysisJson(series, start, end) {
  return JSON.stringify({
    exported: localIso(new Date(piNowMs())),
    window: { start, end: end || 'now' },
    utc_offset: piUtcOffsetLabel(),
    note: "Times are the Pi's local time. Values are as stored, not smoothed.",
    fields: series.map(({ f, points }) => ({
      id: f.id, node: f.node, node_name: nodeInfo(f.node).name, sensor_type: f.type, key: f.key,
      label: chipLabel(f), unit: downloadUnit(f), readings: points,
    })),
  }, null, 1);
}

function saveFile(text, name, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function downloadAnalysisData(format) {
  toggleDownloadMenu(false);
  if (analysisTab === 'uploads') return downloadUploadData(format);
  const fields = plottedFields().filter(Boolean);
  if (!fields.length) {
    showAnalysisStatus('Pick at least one field to download.', 'warn');
    return;
  }
  const start = inputToIso(document.getElementById('range-start').value);
  const end = liveData ? null : inputToIso(document.getElementById('range-end').value);
  const btn = document.getElementById('download-btn');
  btn.disabled = true;
  showAnalysisStatus('preparing the download...');
  try {
    const packets = await fetchForFields(fields, start, end);
    const series = fields.map(f => {
      const { xs, ys } = extractPoints(packets[seriesKey(f)] || [], f.key);
      const values = convertForField(f, ys);
      return { f, points: xs.map((x, i) => [x.replace(' ', 'T'), values[i]]) };
    });
    const count = series.reduce((n, s) => n + s.points.length, 0);
    if (!count) {
      showAnalysisStatus('No readings for those fields in this window, so nothing to download.', 'warn');
      return;
    }
    const stamp = iso => (iso || localIso(new Date(piNowMs()))).slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
    const name = `garden_${stamp(start)}_to_${stamp(end)}.${format}`;
    if (format === 'csv') saveFile(analysisCsv(series), name, 'text/csv;charset=utf-8');
    else saveFile(analysisJson(series, start, end), name, 'application/json');
    showAnalysisStatus(`Downloaded ${count.toLocaleString()} readings from ${series.length} field${series.length > 1 ? 's' : ''} (${name}).`);
  } catch (e) {
    console.error('download failed', e);
    showAnalysisStatus(`download failed: ${e.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

// One Y axis per unit (or per field, with "Shared axes" off): fields that
// measure the same thing — two soil moistures, several temperatures — share
// an axis, so there are fewer axes and their lines are directly comparable.
// An axis with one field is drawn in that field's color; a shared one in
// neutral grey, and the legend says which line is which. The first axis is
// on the left; the rest stack on the right, each shifted further out.
const EXTRA_AXIS_STEP = 0.07; // paper-coordinate spacing between stacked right-side axes, desktop baseline
const MIN_AXIS_PX = 46;       // minimum real pixels reserved per stacked axis so its title text
                               // (e.g. "Soil 2 Moisture") doesn't run into the neighboring axis line
const MIN_AXIS_PX_COMPACT = 30; // the same without titles: just room for the tick numbers
const SHARED_AXIS_COLOR = '#8b949e';

// Below this plot width (phones), each axis's sideways title costs too much
// of the plot's width, so compact plots drop them (the legend above the plot
// names the lines). Dragging on a phone scrolls the page rather than zooming
// unless the Zoom button is on.
const COMPACT_PLOT_PX = 600;

let shareAxes = true;
let zoomOnPhone = false;

// What a shared axis is called: the unit the fields have in common.
const UNIT_TITLES = {
  m: 'Moisture', rh: 'Humidity (%)', lux: 'Light (lux)', uvi: 'UV index', voc: 'VOC (raw)',
  soc: 'Charge (%)', v: 'Voltage (V)', ma: 'Current (mA)', mw: 'Power (mW)',
};
function unitTitle(key) {
  if (key.startsWith('u:')) return key.startsWith('u:#') ? '' : key.slice(2);   // an uploaded field's unit
  return key === 'tmp' ? `Temperature (${useFahrenheit ? '°F' : '°C'})` : (UNIT_TITLES[key] || key);
}

// The fields grouped onto axes: [[field, ...], ...], one group per axis.
function axisGroups(fields) {
  if (!shareAxes) return fields.map(f => [f]);
  const byKey = new Map();
  for (const f of fields) {
    if (!byKey.has(f.key)) byKey.set(f.key, []);
    byKey.get(f.key).push(f);
  }
  return [...byKey.values()];
}

// Plotly's name for the axis a field's traces go on ('y', 'y2', ...).
function axisRef(groups, f) {
  const i = groups.findIndex(g => g.includes(f));
  return i <= 0 ? 'y' : `y${i + 1}`;
}

function defaultAxisTitle(group) {
  return group.length === 1 ? fieldLabel(group[0]) : unitTitle(group[0].key);
}

function analysisPlotWidth() {
  const plotEl = document.getElementById('analysis-plot');
  return (plotEl && plotEl.clientWidth) || 600;
}

// The last multi-axis plot, so it can be redrawn for a new width (a phone
// turned sideways) or with zoom switched on, without fetching again.
let lastMultiAxis = null;

// Plot traces on their groups' axes (time series, trend, rate of change).
function plotMultiAxis(traces, groups, titleFn = defaultAxisTitle) {
  lastMultiAxis = { traces, groups, titleFn };
  return drawMultiAxis();
}

function drawMultiAxis() {
  const { traces, groups, titleFn } = lastMultiAxis;
  const compact = analysisPlotWidth() < COMPACT_PLOT_PX;
  document.getElementById('zoom-btn').style.display = compact ? '' : 'none';
  // Plotly draws a little HTML in trace names: each legend entry's text is
  // colored like its line, which is what ties a line to its name.
  const colored = traces.map(t => (t.line && t.line.color)
    ? { ...t, name: `<span style="color:${t.line.color}">${t.name}</span>` } : t);
  const layout = buildTimeSeriesLayout(groups, titleFn, compact);
  const zoomable = !compact || zoomOnPhone;
  if (!zoomable) {
    layout.dragmode = false;
    for (const name of Object.keys(layout)) {
      if (/^[xy]axis\d*$/.test(name)) layout[name] = { ...layout[name], fixedrange: true };
    }
  }
  // Uploads: thin long lines for drawing, its x axis, flight events
  if (analysisTab === 'uploads') uploadDecorate(colored, layout);
  return Plotly.react('analysis-plot', colored, layout,
                      { responsive: true, displaylogo: false, displayModeBar: !compact })
    .then(gd => { if (analysisTab === 'uploads') uploadAfterDraw(gd); return gd; });
}

function toggleShareAxes() {
  shareAxes = !shareAxes;
  updateShareAxesBtn();
  if (['timeseries', 'trend', 'rate'].includes(analysisMode)) runAnalysisPlot();
}

// Shared axes only matters when two picked fields measure the same thing:
// otherwise it's greyed out. When it matters it's teal, with a tick while
// they do share an axis.
function updateShareAxesBtn() {
  const btn = document.getElementById('share-axes-btn');
  if (!btn) return;
  const keys = visibleAnalysisFields().filter(f => tsSelectedFields.has(f.id)).map(f => f.key);
  const shareable = new Set(keys).size < keys.length;
  btn.disabled = !shareable;
  btn.classList.toggle('action-teal', shareable);
  btn.classList.toggle('ticked', shareable && shareAxes);
  btn.setAttribute('aria-pressed', String(shareable && shareAxes));
  btn.title = !shareable ? 'Pick two fields that measure the same thing (two soil moistures, say) to share an axis'
    : shareAxes ? 'Fields with the same unit share one axis: click to give each its own'
    : 'Fields with the same unit could share one axis: click to share it';
}

function toggleZoom() {
  zoomOnPhone = !zoomOnPhone;
  document.getElementById('zoom-btn').classList.toggle('active', zoomOnPhone);
  if (lastMultiAxis) drawMultiAxis();
}

// Redraw for the new width once a resize (or rotation) settles.
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (lastMultiAxis) drawMultiAxis(); }, 250);
});

function buildTimeSeriesLayout(groups, titleFn = defaultAxisTitle, compact = false) {
  const layout = { ...PLOTLY_LAYOUT_BASE };
  const extraAxes = Math.max(0, groups.length - 1);

  // EXTRA_AXIS_STEP is a *paper-fraction*, so the same value reserves fewer
  // and fewer actual pixels as the plot gets narrower (e.g. on mobile).
  // Read the plot's real rendered width and widen the step when needed so
  // every stacked axis keeps at least MIN_AXIS_PX of room regardless of
  // screen size.
  const plotWidth = analysisPlotWidth();
  const minAxisPx = compact ? MIN_AXIS_PX_COMPACT : MIN_AXIS_PX;
  const extraAxisStep = Math.max(compact ? 0 : EXTRA_AXIS_STEP, minAxisPx / plotWidth);

  // The right-hand axes live in the plot's own area, which the x axis gives
  // up for them (its domain ends at 1 - rightMargin); the last one's numbers
  // end at the plot's right edge. So the page margin only needs a sliver —
  // reserving their width there as well left an empty strip on the right.
  const rightMargin = extraAxes * extraAxisStep;
  layout.xaxis = { ...PLOTLY_LAYOUT_BASE.xaxis, domain: [0, 1 - rightMargin],
                   ...(compact ? { nticks: 4 } : {}) };   // few enough to sit level, not slanted
  layout.margin = { ...PLOTLY_LAYOUT_BASE.margin, r: compact ? 4 : 20, ...(compact ? { l: 10 } : {}) };
  if (compact) layout.legend = { ...PLOTLY_LAYOUT_BASE.legend, font: { size: 10 } };

  groups.forEach((group, i) => {
    const color = group.length === 1 ? fieldColor(group[0]) : SHARED_AXIS_COLOR;
    const axisStyle = {
      gridcolor: i === 0 ? PLOTLY_LAYOUT_BASE.yaxis.gridcolor : 'transparent',
      linecolor: color,
      zerolinecolor: PLOTLY_LAYOUT_BASE.yaxis.zerolinecolor,
      tickfont: compact ? { color, size: 9 } : { color },
      ...(compact ? { nticks: 5 } : { title: { text: titleFn(group), font: { color } } }),
      // Without this, Plotly draws the title at a fixed offset from the axis
      // line regardless of how wide the tick labels render — fine once there
      // are enough stacked axes pushing everything outward, but with only
      // one or two axes the title sits right on top of the tick numbers.
      // automargin makes Plotly measure the actual rendered label width and
      // reserve room for it instead.
      automargin: true,
    };
    if (i === 0) {
      layout.yaxis = axisStyle;
    } else {
      layout[`yaxis${i + 1}`] = {
        ...axisStyle,
        overlaying: 'y',
        side: 'right',
        anchor: i === 1 ? 'x' : 'free',
        position: i === 1 ? undefined : (1 - rightMargin) + (i - 1) * extraAxisStep,
      };
    }
  });

  return layout;
}

async function plotTimeSeries(start, end) {
  const fields = visibleAnalysisFields().filter(f => tsSelectedFields.has(f.id));
  if (!fields.length) {
    showAnalysisStatus('select at least one field above', true);
    Plotly.purge('analysis-plot');
    return;
  }
  if (!showRawData && !showSmoothedData) {
    showAnalysisStatus('enable raw or smoothed data above', true);
    Plotly.purge('analysis-plot');
    return;
  }

  const packetsBySeries = await fetchForFields(fields, start, end);

  // Up to two traces per field (raw + smoothed), sharing that field's axis.
  // When both are on, the raw trace is faded so the smoothed line reads as
  // the headline and raw shows through as texture underneath it; when
  // smoothed is off, raw goes back to full weight (the original look).
  // Only one of the two carries the legend entry per field, so turning a
  // trace off doesn't leave a stale legend label or double it up.
  const traces = [];
  let anyPoints = false;

  const groups = axisGroups(fields);
  fields.forEach((f, i) => {
    const { xs, ys: rawYs } = extractPoints(packetsBySeries[seriesKey(f)], f.key);
    const ys = convertForField(f, rawYs);
    if (xs.length) anyPoints = true;
    const yaxis = axisRef(groups, f);
    const color = fieldColor(f);
    // Uploads from more than one file: each file's lines under its name in the legend
    const lg = f.upload ? uploadLegend(f, fields) : null;
    const name = lg ? lg.name : fieldLabel(f);

    if (showRawData) {
      traces.push({
        ...(lg ? lg.group : {}),
        x: xs, y: ys,
        type: 'scatter', mode: 'lines+markers',
        name,
        line: { color, width: showSmoothedData ? 1 : 1.5 },
        marker: { color, size: showSmoothedData ? 2 : 3 },
        opacity: showSmoothedData ? 0.4 : 1,
        yaxis,
        showlegend: !showSmoothedData,
      });
    }

    // Skip smoothing on series too short for the window to mean anything —
    // it'd just redraw the raw line under a different name.
    if (showSmoothedData && ys.length >= 3) {
      traces.push({
        ...(lg ? lg.group : {}),
        x: xs, y: movingAverage(ys, SMOOTHING_WINDOW),
        type: 'scatter', mode: 'lines',
        name,
        line: { color, width: 2.5 },
        yaxis,
        showlegend: true,
      });
    }

    // An uploaded file's reading from before its data (a rocket's "data preview")
    if (f.upload) {
      const preview = uploadPreviewTrace(f, yaxis, color);
      if (preview) traces.push(preview);
    }
  });

  showAnalysisStatus(anyPoints ? '' : 'no data in that range for the selected field(s)', true);

  plotMultiAxis(traces, groups);
}

async function plotScatter(start, end) {
  const xField = fieldById(document.getElementById('scatter-x-select').value);
  const yField = fieldById(document.getElementById('scatter-y-select').value);

  if (!xField || !yField) {
    showAnalysisStatus('pick an X and a Y field above', true);
    Plotly.purge('analysis-plot');
    return;
  }
  const bySeries = await fetchForFields([xField, yField], start, end);
  const xPackets = bySeries[seriesKey(xField)], yPackets = bySeries[seriesKey(yField)];

  const { xs: xTs, ys: xValsRaw } = extractPoints(xPackets, xField.key);
  const { xs: yTs, ys: yValsRaw } = extractPoints(yPackets, yField.key);
  const xVals = convertForField(xField, xValsRaw);
  const yVals = convertForField(yField, yValsRaw);
  const { pairedX, pairedY } = nearestJoin(xTs, xVals, yTs, yVals);

  if (!pairedX.length) {
    showAnalysisStatus('no overlapping data to pair in that range', true);
    Plotly.purge('analysis-plot');
    return;
  }

  showAnalysisStatus('');
  // A long upload: every nth pair is plenty to see the shape, and quick to draw
  const every = analysisTab === 'uploads' ? Math.ceil(pairedX.length / 20000) : 1;
  Plotly.newPlot('analysis-plot', [{
    x: every > 1 ? pairedX.filter((_, i) => i % every === 0) : pairedX,
    y: every > 1 ? pairedY.filter((_, i) => i % every === 0) : pairedY,
    type: 'scatter', mode: 'markers',
    marker: { color: '#39d0c4', size: 6, opacity: 0.7 },
  }], {
    ...PLOTLY_LAYOUT_BASE,
    xaxis: { ...PLOTLY_LAYOUT_BASE.xaxis, title: fieldLabel(xField) },
    yaxis: { ...PLOTLY_LAYOUT_BASE.yaxis, title: fieldLabel(yField) },
  }, { responsive: true, displaylogo: false });
}

// Splits a series into one bucket per calendar date (using the date portion
// of each already-local ts string), and rewrites every timestamp onto a
// shared reference date ("2000-01-01") so Plotly can plot all days on one
// time-of-day x-axis instead of them trailing off across real calendar time.
// Returns [[dateStr, {times, values}], ...] sorted oldest first.
function groupByCalendarDay(xs, ys) {
  const days = new Map();
  for (let i = 0; i < xs.length; i++) {
    const [dateStr, timeStr] = xs[i].split(' ');
    if (!dateStr || !timeStr) continue;
    if (!days.has(dateStr)) days.set(dateStr, { times: [], values: [] });
    const day = days.get(dateStr);
    day.times.push(`2000-01-01 ${timeStr}`);
    day.values.push(ys[i]);
  }
  return [...days.entries()].sort(([a], [b]) => a.localeCompare(b));
}

// Past this many overlapping days, the day/day view gets hard to read as
// distinct lines rather than a solid band — not a hard limit (it still
// renders), just the point where the in-panel warning below suggests a
// shorter range or using the isolate-on-click interaction.
const DAYOVER_CROWD_THRESHOLD = 10;

// Legend-click isolation state for the currently-drawn day/day plot: which
// trace (if any) is isolated, and the original per-trace opacity/width to
// restore to when it's un-isolated. Module-level since it needs to survive
// between the click handler and later re-renders of the same plot.
let dayOverIsolatedIndex = null;
let dayOverBaseOpacities = [];
let dayOverBaseWidths = [];

async function plotDayOverDay(start, end) {
  const field = fieldById(document.getElementById('dayover-field-select').value);
  if (!field) {
    showAnalysisStatus('select a field above', true);
    Plotly.purge('analysis-plot');
    return;
  }

  const packets = await fetchSeries(field.type, start, end, field.node);
  const { xs, ys: rawYs } = extractPoints(packets, field.key);
  const ys = convertForField(field, rawYs);
  const dayGroups = groupByCalendarDay(xs, ys);

  if (!dayGroups.length) {
    showAnalysisStatus('no data in that range for the selected field', true);
    Plotly.purge('analysis-plot');
    return;
  }

  const color = fieldColor(field);
  const n = dayGroups.length;

  // Oldest day faintest, most recent day at full strength and a slightly
  // thicker line, so "today vs. the usual pattern" reads at a glance instead
  // of needing to check the legend.
  const traces = dayGroups.map(([dateStr, day], i) => {
    const age = n > 1 ? i / (n - 1) : 1;
    return {
      x: day.times, y: day.values,
      type: 'scatter', mode: 'lines',
      name: dateStr,
      line: { color, width: i === n - 1 ? 2.5 : 1.5 },
      opacity: 0.25 + age * 0.75,
    };
  });

  dayOverIsolatedIndex = null;
  dayOverBaseOpacities = traces.map(t => t.opacity);
  dayOverBaseWidths = traces.map(t => t.line.width);

  if (n > DAYOVER_CROWD_THRESHOLD) {
    showAnalysisStatus(
      `showing ${n} overlapping days — click a day in the legend to isolate it, or use a shorter range for a cleaner overlay`,
      'warn'
    );
  } else {
    showAnalysisStatus('');
  }

  const gd = await Plotly.newPlot('analysis-plot', traces, {
    ...PLOTLY_LAYOUT_BASE,
    xaxis: {
      ...PLOTLY_LAYOUT_BASE.xaxis,
      type: 'date',
      tickformat: '%H:%M',
      title: { text: 'Time of day' },
      range: ['2000-01-01 00:00:00', '2000-01-02 00:00:00'],
    },
    yaxis: { ...PLOTLY_LAYOUT_BASE.yaxis, title: { text: fieldLabel(field) } },
  }, { responsive: true, displaylogo: false });

  // Redraws reuse the same DOM node, so drop any listener from a previous
  // draw before attaching a fresh one — otherwise clicks would fire the
  // stale closure's traces/lengths alongside the current one.
  if (gd.removeAllListeners) gd.removeAllListeners('plotly_legendclick');
  gd.on('plotly_legendclick', (evt) => {
    const idx = evt.curveNumber;
    if (dayOverIsolatedIndex === idx) {
      // Clicking the already-isolated day again restores the normal
      // age-based fade for every day.
      Plotly.restyle(gd, { opacity: dayOverBaseOpacities, 'line.width': dayOverBaseWidths });
      dayOverIsolatedIndex = null;
    } else {
      const total = dayOverBaseOpacities.length;
      const opacities = Array.from({ length: total }, (_, i) => (i === idx ? 1 : 0.06));
      const widths = Array.from({ length: total }, (_, i) => (i === idx ? Math.max(3, dayOverBaseWidths[idx] + 0.5) : 1));
      Plotly.restyle(gd, { opacity: opacities, 'line.width': widths });
      dayOverIsolatedIndex = idx;
    }
    return false; // suppress Plotly's default legend-click behavior (hiding the trace)
  });
}

// Ordinary least squares on (timestamp, value) pairs. xs are the same
// 'YYYY-MM-DD HH:MM:SS' local strings extractPoints returns everywhere else.
// Returns null when there's nothing to fit (fewer than 2 points, or every
// point landed on the same timestamp).
function linearRegression(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;

  const xNums = xs.map(t => new Date(t).getTime());
  const xMean = xNums.reduce((a, b) => a + b, 0) / n;
  const yMean = ys.reduce((a, b) => a + b, 0) / n;

  let num = 0, den = 0;
  for (let i = 0; i < n; i++) {
    num += (xNums[i] - xMean) * (ys[i] - yMean);
    den += (xNums[i] - xMean) ** 2;
  }
  if (den === 0) return null; // all points at the same timestamp — no time spread to fit against

  const slope = num / den; // units per millisecond
  const intercept = yMean - slope * xMean;

  let ssRes = 0, ssTot = 0;
  for (let i = 0; i < n; i++) {
    const predicted = intercept + slope * xNums[i];
    ssRes += (ys[i] - predicted) ** 2;
    ssTot += (ys[i] - yMean) ** 2;
  }
  const r2 = ssTot === 0 ? 1 : 1 - ssRes / ssTot; // ssTot===0 means every y was identical — a flat fit is a perfect fit

  // xNums[0]/[n-1] rather than Math.min/max — extractPoints' input is
  // already ts-ascending, so this avoids an extra pass over n points.
  return { slope, intercept, r2, xMinMs: xNums[0], xMaxMs: xNums[n - 1] };
}

// Inverse of extractPoints' `p.ts.replace('T', ' ')` — turns a millisecond
// timestamp back into the same local 'YYYY-MM-DD HH:MM:SS' string format so
// the regression line's endpoints plot on the same local-time axis as the
// raw points instead of drifting via a UTC round-trip through toISOString().
function msToLocalTsString(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
       + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function plotTrend(start, end) {
  const fields = visibleAnalysisFields().filter(f => tsSelectedFields.has(f.id));
  if (!fields.length) {
    showAnalysisStatus('select at least one field above', true);
    Plotly.purge('analysis-plot');
    return;
  }

  const packetsBySeries = await fetchForFields(fields, start, end);

  const traces = [];
  let anyFit = false;

  const groups = axisGroups(fields);
  fields.forEach((f, i) => {
    const { xs, ys: rawYs } = extractPoints(packetsBySeries[seriesKey(f)], f.key);
    const ys = convertForField(f, rawYs);
    const yaxis = axisRef(groups, f);
    const color = fieldColor(f);

    // Faint raw points behind the fitted line so a straight line drawn
    // through genuinely noisy, non-trending data still reads as "noisy,
    // not really trending" rather than looking authoritative on its own.
    traces.push({
      x: xs, y: ys,
      type: 'scatter', mode: 'markers',
      marker: { color, size: 3, opacity: 0.3 },
      yaxis,
      showlegend: false,
      hoverinfo: 'skip',
    });

    const fit = linearRegression(xs, ys);
    if (!fit) return;
    anyFit = true;

    // Fit runs on the already-unit-converted ys, so for a temp field in °F
    // mode the slope comes out directly in °F/day — no separate conversion
    // of the fit result needed.
    const per = analysisTab === 'uploads' ? uploadRatePer() : { per: 86400000, label: 'day' };
    const slopePerDay = fit.slope * per.per; // ms -> day, easier to read than a per-ms number
    const p0 = fit.intercept + fit.slope * fit.xMinMs;
    const p1 = fit.intercept + fit.slope * fit.xMaxMs;
    const sign = slopePerDay >= 0 ? '+' : '';
    const asX = v => (typeof xs[0] === 'number' ? v : msToLocalTsString(v));   // an upload's x may be plain numbers

    traces.push({
      x: [asX(fit.xMinMs), asX(fit.xMaxMs)],
      y: [p0, p1],
      type: 'scatter', mode: 'lines',
      name: `${fieldLabel(f)} (${sign}${Math.abs(slopePerDay) < 0.001 && slopePerDay ? slopePerDay.toExponential(2) : slopePerDay.toFixed(3)}/${per.label}, R²=${fit.r2.toFixed(2)})`,
      line: { color, width: 2.5 },
      yaxis,
    });
  });

  showAnalysisStatus(anyFit ? '' : 'not enough data to fit a trend for the selected field(s)', true);

  plotMultiAxis(traces, groups);
}

// First-difference rate of change, expressed as units-per-minute regardless
// of how far apart consecutive readings actually were, so a gap in polling
// doesn't masquerade as a slow rate. Output is one point shorter than the
// input (no rate defined before the first reading).
function computeRateOfChange(xs, ys, per = 60000) {
  const outX = [], outY = [];
  const t = x => (typeof x === 'number' ? x : new Date(x).getTime());   // an upload's x may be plain numbers
  for (let i = 1; i < xs.length; i++) {
    const dtMs = t(xs[i]) - t(xs[i - 1]);
    if (dtMs <= 0) continue; // guard against a duplicate or out-of-order timestamp
    outX.push(xs[i]);
    outY.push((ys[i] - ys[i - 1]) / (dtMs / per));
  }
  return { xs: outX, ys: outY };
}

async function plotRateOfChange(start, end) {
  const fields = visibleAnalysisFields().filter(f => tsSelectedFields.has(f.id));
  if (!fields.length) {
    showAnalysisStatus('select at least one field above', true);
    Plotly.purge('analysis-plot');
    return;
  }

  const packetsBySeries = await fetchForFields(fields, start, end);

  const traces = [];
  let anyPoints = false;
  const rate = analysisTab === 'uploads' ? uploadRatePer() : { per: 60000, label: 'min' };

  const groups = axisGroups(fields);
  fields.forEach((f, i) => {
    const { xs, ys: rawYs } = extractPoints(packetsBySeries[seriesKey(f)], f.key);
    const ys = convertForField(f, rawYs);
    const { xs: rxs, ys: rys } = computeRateOfChange(xs, ys, rate.per);
    if (rxs.length) anyPoints = true;

    traces.push({
      x: rxs, y: rys,
      type: 'scatter', mode: 'lines',
      name: fieldLabel(f),
      line: { color: fieldColor(f), width: 1.5 },
      yaxis: axisRef(groups, f),
    });
  });

  showAnalysisStatus(anyPoints ? '' : 'no data in that range for the selected field(s)', true);

  // titleFn appends the unit so an axis reading "Soil 2 · Moisture (Δ/min)"
  // doesn't get mistaken for the raw-value axis it's derived from.
  plotMultiAxis(traces, groups, g => `${defaultAxisTitle(g)} (Δ/${rate.label})`);
}

// Standard Pearson correlation coefficient. Returns null rather than NaN
// when either series has zero variance (e.g. a field that didn't move at
// all in this window) — a flat line isn't "uncorrelated", it's undefined,
// and the heatmap renders null cells as blank instead of misleadingly 0.
function pearsonCorrelation(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  const xMean = xs.reduce((a, b) => a + b, 0) / n;
  const yMean = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, denX = 0, denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - xMean, dy = ys[i] - yMean;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  if (denX === 0 || denY === 0) return null;
  return num / Math.sqrt(denX * denY);
}

async function plotCorrelation(start, end) {
  const fields = visibleAnalysisFields().filter(f => tsSelectedFields.has(f.id));
  if (fields.length < 2) {
    showAnalysisStatus('select at least two fields above', true);
    Plotly.purge('analysis-plot');
    return;
  }

  const packetsBySeries = await fetchForFields(fields, start, end);

  const series = fields.map(f => extractPoints(packetsBySeries[seriesKey(f)], f.key));

  // nearestJoin walks from series i's timestamps toward series j's, so the
  // pairing (and therefore the coefficient) can differ very slightly
  // depending on which of the two is "i" — fine for a heatmap meant to
  // surface which pairs are worth a closer look in Scatter, not to be a
  // precise statistical instrument.
  const n = fields.length;
  const z = [];
  let anyPair = false;
  for (let i = 0; i < n; i++) {
    const row = [];
    for (let j = 0; j < n; j++) {
      if (i === j) { row.push(1); continue; }
      const { pairedX, pairedY } = nearestJoin(series[i].xs, series[i].ys, series[j].xs, series[j].ys);
      const r = pearsonCorrelation(pairedX, pairedY);
      if (r !== null) anyPair = true;
      row.push(r);
    }
    z.push(row);
  }

  showAnalysisStatus(anyPair ? '' : 'not enough overlapping data to correlate the selected fields', true);

  // Correlation itself is unaffected by an affine unit conversion (Pearson's
  // r is scale/offset invariant), so only the labels need the unit suffix
  // here — no need to run the paired values through convertForField.
  const labels = fields.map(f => fieldLabel(f));
  Plotly.newPlot('analysis-plot', [{
    type: 'heatmap',
    z, x: labels, y: labels,
    zmin: -1, zmax: 1,
    colorscale: [[0, '#f85149'], [0.5, '#161b22'], [1, '#39d0c4']],
    texttemplate: '%{z:.2f}',
    textfont: { color: '#c9d1d9', size: 10 },
    hoverongaps: false,
    colorbar: { tickfont: { color: '#8b949e' }, outlinewidth: 0 },
  }], {
    ...PLOTLY_LAYOUT_BASE,
    margin: { l: 120, r: 20, t: 20, b: 100 },
    xaxis: { ...PLOTLY_LAYOUT_BASE.xaxis, tickangle: -35, automargin: true },
    yaxis: { ...PLOTLY_LAYOUT_BASE.yaxis, automargin: true },
  }, { responsive: true, displaylogo: false });
}

// Aim for a manageable number of columns regardless of how wide the
// selected range is, so a 30-day view and a 1-hour view both render as a
// readable grid instead of either a wall of pixels or a nearly-empty row.
const GAP_TARGET_BUCKETS = 60;

async function plotDataGaps(start, end) {
  const fields = visibleAnalysisFields().filter(f => tsSelectedFields.has(f.id));
  if (!fields.length) {
    showAnalysisStatus('select at least one field above', true);
    Plotly.purge('analysis-plot');
    return;
  }

  const packetsBySeries = await fetchForFields(fields, start, end);

  // start/end come from inputToIso as "YYYY-MM-DDTHH:MM:SS"; normalize to
  // the same space-separated form extractPoints() already uses everywhere
  // else so both sides of the bucketing math parse identically.
  const startMs = new Date(start.replace('T', ' ')).getTime();
  const endMs = new Date(end.replace('T', ' ')).getTime();
  const bucketMs = Math.max(60000, Math.ceil((endMs - startMs) / GAP_TARGET_BUCKETS));
  const bucketCount = Math.max(1, Math.ceil((endMs - startMs) / bucketMs));
  const bucketStarts = Array.from({ length: bucketCount }, (_, i) => msToLocalTsString(startMs + i * bucketMs));

  const z = [];          // 0/1 per bucket, drives cell color
  const rawCounts = [];  // actual reading count per bucket, drives hover text
  let anyData = false;

  fields.forEach(f => {
    const { xs } = extractPoints(packetsBySeries[seriesKey(f)], f.key);
    const counts = new Array(bucketCount).fill(0);
    for (const x of xs) {
      const t = new Date(x).getTime();
      if (t < startMs || t > endMs) continue;
      const idx = Math.min(bucketCount - 1, Math.floor((t - startMs) / bucketMs));
      counts[idx]++;
    }
    if (counts.some(c => c > 0)) anyData = true;
    rawCounts.push(counts);
    z.push(counts.map(c => (c > 0 ? 1 : 0)));
  });

  showAnalysisStatus(anyData ? '' : 'no data in that range for the selected field(s)', true);

  Plotly.newPlot('analysis-plot', [{
    type: 'heatmap',
    z, x: bucketStarts, y: fields.map(f => fieldLabel(f)),
    customdata: rawCounts,
    hovertemplate: '%{y}<br>%{x}<br>%{customdata} reading(s)<extra></extra>',
    zmin: 0, zmax: 1,
    colorscale: [[0, '#f85149'], [1, '#39d0c4']],
    showscale: false,
    hoverongaps: false,
    xgap: 1, ygap: 4,
  }], {
    ...PLOTLY_LAYOUT_BASE,
    margin: { l: 140, r: 20, t: 20, b: 60 },
    xaxis: { ...PLOTLY_LAYOUT_BASE.xaxis, type: 'date', automargin: true },
    yaxis: { ...PLOTLY_LAYOUT_BASE.yaxis, automargin: true },
  }, { responsive: true, displaylogo: false });
}

// How long the first plot waits for /api/field_coverage before going ahead
// with the built-in default fields
const COVERAGE_WAIT_MS = 6000;

async function initAnalysisPanel() {
  await fetchAvailableFields(); // determines which checkboxes/options even show up
  buildPresetButtons();
  renderModeInfo(analysisMode); // HTML marks 'timeseries' active by default but never calls setAnalysisMode() for it
  const defaultBtn = document.querySelector('.preset-btn[data-minutes="1440"]');
  // default range: last 24h, and the default fields ones with data in it
  await Promise.race([applyPreset(1440, defaultBtn), new Promise(r => setTimeout(r, COVERAGE_WAIT_MS))]);
  pickDefaultFields();
  buildFieldPicker();
  // a typed-in range greys out its fields too
  for (const id of ['range-start', 'range-end']) {
    document.getElementById(id).addEventListener('change', () => {
      document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active'));
      if (analysisTab === 'garden') updateFieldCoverage();
    });
  }
  runAnalysisPlot(); // draw something on load rather than an empty panel
}
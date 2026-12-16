const DATA_WINDOW_MINUTES = 360;  // how much history /api/data returns (6 hours)
const WINDOW = 2000;              // cap on packets kept in memory (used when triggerRefresh merges a manual poll in)
const REFRESH_MS = 10000;
const NODES_REFRESH_MS = 60000;   // the node list (names, colors, soil calibration) again

// Cloudflare Tunnel + domain — dashboard reads live from sensors.db via /api/data.
const API_BASE = "https://api.fletchermeyers.com";

// ── Nodes ─────────────────────────────────────────────────────────────────────
// Display name, short name (used in plot labels) and color for each
// node ID, read from the Pi's node list (/api/nodes) by loadNodes() — add a
// node on the Pi with node_setup.py, not here. The list below is only used
// if the Pi can't be reached.
// A node that isn't listed still shows up, as "Node N" in one of the
// fallback colors. Colors stay clear of the green/amber/red used for status
// so a node never reads as a warning. Shared with analysis.js (loaded after
// this file, same page scope).
//
// `battery` says which sensor measures the node's supply, for the Nodes
// card: a MAX17048 fuel gauge ("batt": charge % and cell voltage) unless
// set otherwise, e.g. an INA238 power monitor ("pw0": voltage and current).

const NODES = {
  1: { name: 'Pico (CircuitPython)', short: 'Pico', color: '#79c0ff',
       battery: { type: 'pw0', label: 'CAR BATTERY' } },
  2: { name: 'M0 (Arduino)',         short: 'M0',   color: '#f778ba' },
};
const NODES_URL = `${API_BASE}/api/nodes`;

// Replace NODES with the Pi's list. Never throws: on any problem the
// built-in list above stays, so the dashboard still starts.
async function loadNodes(timeoutMs = 4000) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(NODES_URL, { cache: 'no-cache', signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const listed = (await res.json()).nodes;
    if (!listed || typeof listed !== 'object' || !Object.keys(listed).length) {
      throw new Error('no "nodes" in it');
    }
    for (const id of Object.keys(NODES)) delete NODES[id];
    for (const [id, n] of Object.entries(listed)) {
      NODES[id] = {
        name: n.name || `Node ${id}`,
        short: n.short || `N${id}`,
        color: n.color || nodeInfo.fallbackColor(id),
        link: n.link || 'radio',              // the one in use right now
        links: n.links || [n.link || 'radio'], // all it has, in order of preference
        ...(n.battery ? { battery: n.battery } : {}),
        ...(n.soil ? { soil: n.soil } : {}),   // soil sensor calibration (node_setup.py calibrate)
      };
    }
  } catch (e) {
    console.warn(`Couldn't load ${NODES_URL}, using the built-in node list:`, e);
  }
  // Remember the list's own colors (to go back to), then apply this
  // browser's picks.
  piNodeColors = Object.fromEntries(Object.entries(NODES).map(([id, n]) => [id, n.color]));
  for (const [id, color] of Object.entries(nodeColorOverrides)) {
    if (NODES[id]) NODES[id].color = color;
  }
}

// ── Node colors picked on this page ──
// A node's color comes from the Pi's node list unless it's been changed with
// the color picker in its details row; that choice is kept in this browser
// (it doesn't change nodes.json). Everything tinted by the node follows.
const NODE_COLORS_KEY = 'gardenDashboardNodeColors';
let nodeColorOverrides = (function () {
  try { return JSON.parse(localStorage.getItem(NODE_COLORS_KEY)) || {}; } catch (e) { return {}; }
})();
let piNodeColors = {};   // the Pi's own color for each node, to go back to

function setNodeColor(n, color, save = true) {
  const id = String(n);
  if (!NODES[id]) return;
  NODES[id].color = color || piNodeColors[id] || NODES[id].color;
  if (save) {
    if (color) nodeColorOverrides[id] = color; else delete nodeColorOverrides[id];
    try { localStorage.setItem(NODE_COLORS_KEY, JSON.stringify(nodeColorOverrides)); } catch (e) { /* non-fatal */ }
  }
  const c = NODES[id].color;
  document.querySelectorAll(`[data-node="${id}"]`).forEach(el => el.style.setProperty('--node-color', c));
  renderNodeStatus(lastByNode);
  document.querySelectorAll('#grid > .card-group').forEach(refreshGroup);
  const picker = document.querySelector(`#node-panel-${id} .node-color-picker`);
  if (picker && picker.value !== c) picker.value = c;
  document.querySelector(`#node-panel-${id} .node-color-reset`)?.toggleAttribute('hidden', !(id in nodeColorOverrides));
  if (typeof buildFieldPicker === 'function') buildFieldPicker();
}
const DEFAULT_BATTERY = { type: 'batt', label: 'BATTERY' };
const NODE_FALLBACK_COLORS = ['#d2a8ff', '#ffa657', '#a5d6ff', '#7ee787'];

// Node 0 is the Pi itself: its power readings (raspberrypi/pi_power.py).
const PI_NODE = 0;
const PI_INFO = { name: 'Raspberry Pi', short: 'Pi', color: '#7ee787' };

function nodeInfo(n) {
  if (Number(n) === PI_NODE) return PI_INFO;
  const known = NODES[n];
  if (known) return known;
  return { name: `Node ${n}`, short: `N${n}`, color: nodeInfo.fallbackColor(n) };
}
nodeInfo.fallbackColor = n => NODE_FALLBACK_COLORS[(Number(n) || 0) % NODE_FALLBACK_COLORS.length];

// Configured nodes plus any others that turn up in the data, in ID order.
function knownNodeIds(extra = []) {
  const ids = new Set([...Object.keys(NODES).map(Number), ...extra.map(Number)]);
  return [...ids].filter(n => !Number.isNaN(n)).sort((a, b) => a - b);
}

// ── Unit preference (°C/°F) ─────────────────────────────────────────────────
// Single global flag, shared with analysis.js (loaded right after this file,
// same page scope — no module system here, so a plain global is simplest).
// Sensors always report Celsius; this only affects display. Conversion
// happens at render/trace-build time on already-fetched data, never at the
// query layer, so it's cheap arithmetic regardless of range length.
// Persisted the same way card layout prefs are (plain localStorage — this is
// the real deployed site, not an Artifact).

const UNIT_PREF_KEY = 'gardenDashboardUnitPref';

let useFahrenheit = (function () {
  try { return localStorage.getItem(UNIT_PREF_KEY) === 'F'; } catch (e) { return false; }
})();

function celsiusToFahrenheit(c) { return c * 9 / 5 + 32; }

// Always format for display through this — never read `useFahrenheit`
// directly when showing a value, so a missed spot can't silently show raw
// Celsius under an °F label.
function formatTemp(c) { return useFahrenheit ? celsiusToFahrenheit(c) : c; }

function tempUnitLabel() { return useFahrenheit ? '°F' : '°C'; }

function setUnitPref(pref) {
  useFahrenheit = pref === 'F';
  try { localStorage.setItem(UNIT_PREF_KEY, pref); } catch (e) { /* non-fatal */ }

  document.getElementById('unit-c-btn')?.classList.toggle('active', !useFahrenheit);
  document.getElementById('unit-f-btn')?.classList.toggle('active', useFahrenheit);

  // Re-render everything that shows a temperature under the new unit.
  if (currentPackets.length) renderAll(currentPackets);
  // analysis.js and weather.js, loaded right after this file — guarded in
  // case either hasn't initialized yet.
  if (typeof buildFieldPicker === 'function') buildFieldPicker();
  if (typeof runAnalysisPlot === 'function') runAnalysisPlot();
  if (typeof renderWeather === 'function' && lastWeatherData) renderWeather(lastWeatherData);
}

function initUnitToggle() {
  document.getElementById('unit-c-btn')?.classList.toggle('active', !useFahrenheit);
  document.getElementById('unit-f-btn')?.classList.toggle('active', useFahrenheit);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// A soil sensor's raw reading as 0-100%. A calibrated sensor (nodes.json
// "soil", set with node_setup.py calibrate) reads 0% at its dry reading and
// 100% at its just-watered one; otherwise, or for an end not measured yet,
// the seesaw's usual range (200 in air to ~1023) fills in.
const SOIL_DRY = 200, SOIL_WET = 1023;
const SOIL_CALIBRATING_COLOR = '#bc8cff';   // --purple: an SVG stroke attribute can't use var()

// What a sensor calibrating itself is waiting for ({since, watered} from
// nodes.json): the watering, or the hour after it for the water to soak in.
function calibratingStatus(auto) {
  const hhmm = iso => iso.slice(11, 16);
  if (!auto.watered) {
    return { short: 'calibrating · water it',
             long: 'Calibrating: once it has been in its dry soil a few minutes, water it thoroughly' };
  }
  const done = new Date(new Date(auto.watered).getTime() + 60 * 60000);
  const at = `${String(done.getHours()).padStart(2, '0')}:${String(done.getMinutes()).padStart(2, '0')}`;
  return { short: `calibrating · done ~${at}`,
           long: `Calibrating: watered at ${hhmm(auto.watered)}; the wet reading is taken by ${at}` };
}
function soilPct(raw, calibration) {
  const dry = calibration?.dry ?? SOIL_DRY;
  const wet = calibration?.wet ?? SOIL_WET;
  if (dry === wet) return 0;
  return Math.round(clamp((raw - dry) / (wet - dry) * 100, 0, 100));
}

// VOC: SGP40 raw resistance. Higher = cleaner. Typical range ~15000–50000.
// We invert to a 0-100 "pollution" scale for the gauge.
function vocPollution(raw) {
  const lo = 15000, hi = 50000;
  const pct = (raw - lo) / (hi - lo);
  return clamp(Math.round((1 - pct) * 100), 0, 100);
}

// Always called with the raw Celsius reading, never the display-converted
// value — the thresholds encode real thermal state, which doesn't change
// with the unit toggle.
function tempColor(t) {
  if (t < 10) return '#58a6ff';
  if (t < 25) return '#3fb950';
  if (t < 35) return '#d29922';
  return '#f85149';
}

function rhColor(rh) {
  if (rh < 30) return '#d29922';
  if (rh < 70) return '#3fb950';
  return '#58a6ff';
}

function battColor(soc) {
  if (soc > 50) return '#3fb950';
  if (soc > 20) return '#d29922';
  return '#f85149';
}

function luxLabel(lux) {
  if (lux < 10)   return 'dark';
  if (lux < 200)  return 'dim';
  if (lux < 1000) return 'indoor';
  if (lux < 5000) return 'bright';
  return 'direct sun';
}

function uviLabel(uvi) {
  if (uvi < 3) return { label: 'low', cls: 'badge-green' };
  if (uvi < 6) return { label: 'moderate', cls: 'badge-amber' };
  return { label: 'high', cls: 'badge-red' };
}

function vocLabel(poll) {
  if (poll < 30) return { label: 'good', cls: 'badge-green' };
  if (poll < 60) return { label: 'moderate', cls: 'badge-amber' };
  return { label: 'poor', cls: 'badge-red' };
}

// ── The Pi's time ─────────────────────────────────────────────────────────────
// The Pi stamps everything in its own local time, with no time zone on it,
// so a stamp only means anything next to the Pi's own clock: on a device in
// another time zone it would read hours off. piClockOffsetMs is how far the
// Pi's clock reads ahead of this device's (from /api/node_info's "now"), and
// a stamp's age is always measured against piNowMs().
let piClockOffsetMs = 0;

function piNowMs() { return Date.now() + piClockOffsetMs; }

function stampAgeMs(isoTs) {
  return piNowMs() - new Date(String(isoTs).replace('T', ' ')).getTime();
}

// Time zones are whole quarter hours apart, so that much of the offset is
// just where this device is, and what's left is a clock that's really off.
function piZoneShiftMs() { return Math.round(piClockOffsetMs / 900000) * 900000; }
function piClockSkewMin() { return Math.round((piClockOffsetMs - piZoneShiftMs()) / 60000); }

function minutesAgo(isoTs) {
  if (!isoTs) return null;
  const diff = stampAgeMs(isoTs) / 1000;
  if (Number.isNaN(diff)) return null;
  if (diff < 90)    return Math.max(0, Math.round(diff)) + 's ago';
  if (diff < 3600)  return Math.round(diff / 60) + 'm ago';
  if (diff < 86400) return Math.round(diff / 3600) + 'h ago';
  return Math.round(diff / 86400) + 'd ago';
}

// ── Sparkline via Chart.js ────────────────────────────────────────────────────

const sparkCharts = {};

function renderSparkline(canvasId, values, color) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  if (sparkCharts[canvasId]) { sparkCharts[canvasId].destroy(); }
  const labels = values.map((_, i) => i);
  sparkCharts[canvasId] = new Chart(canvas, {
    type: 'line',
    data: {
      labels,
      datasets: [{
        data: values,
        borderColor: color,
        borderWidth: 1.5,
        pointRadius: 0,
        tension: 0.4,
        fill: true,
        backgroundColor: color + '18',
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: { legend: { display: false }, tooltip: { enabled: false } },
      scales: {
        x: { display: false },
        y: { display: false, grace: '10%' }
      },
      elements: { line: { borderCapStyle: 'round' } }
    }
  });
}

// ── SVG donut arc ─────────────────────────────────────────────────────────────

function donutArc(pct, color, bg) {
  const r = 34, cx = 40, cy = 40;
  const circ = 2 * Math.PI * r;
  const dash = (pct / 100) * circ;
  // The gap length must be exactly (circ - dash), not the full circumference.
  // With a nonzero stroke-dashoffset (used below to rotate the start point to
  // 12 o'clock), an oversized gap makes the dash+gap pattern longer than the
  // circle's own path length — the offset then "eats into" the dash segment,
  // so the visible fill comes out shorter than pct (e.g. only ~75% shown at
  // pct=99). Matching the gap to the dash's complement keeps the pattern's
  // period exactly equal to the circle's circumference, so the offset only
  // rotates where the arc starts, without truncating how much of it shows.
  return `<svg viewBox="0 0 80 80" width="80" height="80">
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${bg}" stroke-width="7"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-width="7"
      stroke-dasharray="${dash.toFixed(1)} ${(circ - dash).toFixed(1)}"
      stroke-dashoffset="${(circ/4).toFixed(1)}"
      stroke-linecap="round" transform="rotate(-90 ${cx} ${cy})"/>
  </svg>`;
}

// ── Render functions ─────────────────────────────────────────────────────────
// Each takes the card element it draws into (one card per sensor per node —
// see ensureSensorCard below), so the same function renders every node's copy.

function cardBody(el)  { return el.querySelector('.card-body'); }
function cardBadge(el) { return el.querySelector('.card-badge'); }
function setBadge(el, cls, text) {
  const b = cardBadge(el);
  if (!b) return;
  b.className = 'card-badge ' + cls;
  b.textContent = text;
}

function renderBattery(el, latest, history) {
  const soc = latest.soc ?? 0;
  const v   = latest.v ?? 0;
  const color = battColor(soc);
  setBadge(el, soc > 50 ? 'badge-green' : soc > 20 ? 'badge-amber' : 'badge-red',
           soc > 50 ? 'good' : soc > 20 ? 'low' : 'critical');

  cardBody(el).innerHTML = `
    <div class="big-value" style="color:${color}">${soc.toFixed(1)}<span class="big-unit">%</span></div>
    <div class="sub-value">${v.toFixed(2)} V</div>
    <div class="bar-track">
      <div class="bar-fill" style="width:${soc}%;background:${color}"></div>
    </div>
    <div class="sparkline-row">
      <span class="sparkline-label">SoC history</span>
      <div style="position:relative;height:30px;flex:1"><canvas id="${el.id}-spark"></canvas></div>
    </div>`;

  if (history.length > 1) renderSparkline(`${el.id}-spark`, history, color);
}

function renderSHT(el, latest, tempHist, rhHist) {
  const tmpC = latest.tmp ?? 0;   // always Celsius as read from the sensor
  const rh   = latest.rh ?? 0;

  cardBody(el).innerHTML = `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
      <div>
        <div class="mini-label">TEMP</div>
        <div class="big-value" style="color:${tempColor(tmpC)};font-size:30px">${formatTemp(tmpC).toFixed(1)}<span class="big-unit">${tempUnitLabel()}</span></div>
      </div>
      <div>
        <div class="mini-label">HUMIDITY</div>
        <div class="big-value" style="color:${rhColor(rh)};font-size:30px">${rh.toFixed(1)}<span class="big-unit">%</span></div>
      </div>
    </div>
    <div class="sparkline-row" style="margin-top:12px">
      <span class="sparkline-label">Temp</span>
      <div style="position:relative;height:28px;flex:1"><canvas id="${el.id}-spark-tmp"></canvas></div>
    </div>
    <div class="sparkline-row">
      <span class="sparkline-label">RH</span>
      <div style="position:relative;height:28px;flex:1"><canvas id="${el.id}-spark-rh"></canvas></div>
    </div>`;

  // tempColor is keyed off real thermal state, so it always takes the raw
  // Celsius reading — never the display-converted value — regardless of
  // which unit is currently shown. The sparkline is a shape-only visual (no
  // axis), so an affine unit conversion wouldn't change it; converting
  // anyway keeps the underlying values consistent with what's displayed.
  if (tempHist.length > 1) renderSparkline(`${el.id}-spark-tmp`, tempHist.map(formatTemp), tempColor(tmpC));
  if (rhHist.length > 1)   renderSparkline(`${el.id}-spark-rh`,  rhHist,  rhColor(rh));
}

function renderVOC(el, latest, history) {
  const raw  = latest.voc ?? 0;
  const poll = vocPollution(raw);
  const info = vocLabel(poll);
  setBadge(el, info.cls, info.label);

  const pct = (100 - poll); // pointer: 0% = poor (left), 100% = good (right)

  cardBody(el).innerHTML = `
    <div class="big-value">${raw.toLocaleString()}<span class="big-unit" style="font-size:13px"> raw</span></div>
    <div class="sub-value">higher = cleaner air</div>
    <div class="voc-gauge">
      <div class="voc-labels"><span>poor</span><span>moderate</span><span>good</span></div>
      <div class="voc-gradient-bar">
        <div class="voc-pointer" style="left:${pct}%"></div>
      </div>
    </div>
    <div class="sparkline-row" style="margin-top:8px">
      <span class="sparkline-label">VOC history</span>
      <div style="position:relative;height:28px;flex:1"><canvas id="${el.id}-spark"></canvas></div>
    </div>`;

  if (history.length > 1) renderSparkline(`${el.id}-spark`, history, '#39d0c4');
}

function renderUV(el, latest, luxHist) {
  const lux    = latest.lux ?? 0;
  const uvi    = latest.uvi ?? 0;
  const uvRaw  = latest.uv ?? 0;
  const uvInfo = uviLabel(uvi);

  cardBody(el).innerHTML = `
    <div class="big-value" style="color:#d29922">${lux.toFixed(0)}<span class="big-unit">lux</span></div>
    <div class="sub-value">${luxLabel(lux)}</div>
    <div class="row2" style="margin-top:12px">
      <div class="mini-metric">
        <div class="mini-label">UV INDEX</div>
        <div class="mini-value" style="color:${uvi < 3 ? '#3fb950' : uvi < 6 ? '#d29922' : '#f85149'}">${uvi.toFixed(2)}</div>
      </div>
      <div class="mini-metric">
        <div class="mini-label">UV RAW</div>
        <div class="mini-value">${uvRaw}</div>
      </div>
    </div>
    <div class="sparkline-row" style="margin-top:12px">
      <span class="sparkline-label">Lux trend</span>
      <div style="position:relative;height:28px;flex:1"><canvas id="${el.id}-spark"></canvas></div>
    </div>`;

  if (luxHist.length > 1) renderSparkline(`${el.id}-spark`, luxHist, '#d29922');
}

// Toggles whether a card spans 2 outer-grid columns (`.card-wide`) or just
// one — called from renderSoil/renderPower with the actual connected-sensor
// count so a card that's only using 1 of its possible slots doesn't keep
// reserving the same width it would need for a full set.
function setCardWide(el, wide) {
  el.classList.toggle('card-wide', wide);
}

// soilData: { s0: packet, s1: packet, ... } (or "soil": the M0's older name)
function renderSoil(el, soilData) {
  const present = Object.keys(soilData).sort(bySlot);
  const info = nodeInfo(el.dataset.node);
  const node = info.short;   // shown on each gauge in a combined card

  // Wide only once all 3 slots are actually in use — 1 or 2 arcs fit
  // comfortably in a single-width card, matching how many columns the
  // inner grid is given below.
  setCardWide(el, present.length >= 3);

  if (!present.length) {
    cardBody(el).innerHTML = '<div class="no-data">No soil sensor data</div>';
    return;
  }

  let html = `<div class="soil-grid" style="grid-template-columns:repeat(${present.length}, 1fr)">`;
  for (const type of present) {
    const d = soilData[type];
    const id = type === 'soil' ? '' : type.slice(1);   // the sensor's number
    const calibration = info.soil?.[type];
    const calibrating = calibration?.auto;
    if (calibrating) {
      // Still calibrating itself (soil_calibration.py on the Pi): there's
      // no percent yet, so it shows its raw reading, in purple.
      const status = calibratingStatus(calibrating);
      html += `<div class="soil-card calibrating" title="${status.long}; raw ${d.m}">
        <div class="soil-arc-wrap">
          ${donutArc(soilPct(d.m), SOIL_CALIBRATING_COLOR, '#1a2530')}
          <div class="soil-pct" style="color:${SOIL_CALIBRATING_COLOR}">${Math.round(d.m)}</div>
        </div>
        <div class="soil-label">SENSOR ${id}</div>
        <div class="soil-node">${node}${id ? ` · ${id}` : ''}</div>
        <div class="soil-calibrating">${status.short}</div>
        <div class="soil-temp">${formatTemp(d.tmp).toFixed(1)}${tempUnitLabel()}</div>
      </div>`;
      continue;
    }
    const pct = soilPct(d.m, calibration);
    const color = pct < 20 ? '#f85149' : pct < 40 ? '#d29922' : '#3fb950';
    html += `<div class="soil-card">
      <div class="soil-arc-wrap">
        ${donutArc(pct, color, '#1a2530')}
        <div class="soil-pct" style="color:${color}">${pct}%</div>
      </div>
      <div class="soil-label" title="${calibration ? `Calibrated: dry ${calibration.dry ?? '–'}, wet ${calibration.wet ?? '–'}; raw ${d.m}` : `Not calibrated; raw ${d.m}`}">SENSOR ${id}${calibration ? '' : '<span class="soil-uncal">*</span>'}</div>
      <div class="soil-node">${node}${id ? ` · ${id}` : ''}</div>
      <div class="soil-temp">${formatTemp(d.tmp).toFixed(1)}${tempUnitLabel()}</div>
    </div>`;
  }
  html += '</div>';

  cardBody(el).innerHTML = html;
}

// Power monitor labels — add an entry ('pw0': 'solar panel') to say what an
// INA238 is actually measuring; any other is "pwN · monitor N"
const POWER_NODE_LABELS = {};
function powerLabel(type) { return POWER_NODE_LABELS[type] || `${type} · monitor ${type.slice(2)}`; }

// powerData: { pw0: packet, pw1: packet, ... }
function renderPower(el, powerData) {
  const present = Object.keys(powerData).sort(bySlot);

  if (!present.length) setBadge(el, 'badge-gray', 'no data');
  else setBadge(el, 'badge-blue', `${present.length} active`);

  // Wide as soon as there are 2+ nodes to show side by side — each node's
  // 3-metric row (V / mA / mW) needs more width than a single-column card
  // can spare once there's more than one of them.
  setCardWide(el, present.length >= 2);

  if (!present.length) {
    cardBody(el).innerHTML = '<div class="no-data">No power monitor data</div>';
    return;
  }

  // 1 node gets the full card width; 2+ split into 2 columns (wrapping to
  // additional rows for 3-4) rather than growing wider still.
  const cols = Math.min(present.length, 2);
  let html = `<div class="power-grid" style="grid-template-columns:repeat(${cols}, 1fr)">`;
  for (const id of present) {
    const d = powerData[id];
    const v  = (d.v  ?? 0).toFixed(2);
    const ma = (d.ma ?? 0).toFixed(0);
    const mw = (d.mw ?? 0).toFixed(0);
    // Color current: blue normally, amber if over 5A, red if over 9A
    const maNum = d.ma ?? 0;
    const maColor = maNum > 9000 ? '#f85149' : maNum > 5000 ? '#d29922' : '#58a6ff';
    html += `<div class="power-node">
      <div class="power-node-label">${powerLabel(id)}</div>
      <div class="power-metrics">
        <div class="power-metric-inner">
          <div class="power-metric-val" style="color:#58a6ff">${v}</div>
          <div class="power-metric-unit">VOLTS</div>
        </div>
        <div class="power-metric-inner">
          <div class="power-metric-val" style="color:${maColor}">${ma}</div>
          <div class="power-metric-unit">mA</div>
        </div>
        <div class="power-metric-inner">
          <div class="power-metric-val" style="color:#bc8cff">${mw}</div>
          <div class="power-metric-unit">mW</div>
        </div>
      </div>
    </div>`;
  }
  html += '</div>';
  cardBody(el).innerHTML = html;
}

function renderHealth(el, packets) {
  const NON_SENSOR = new Set(['ts', 'sync_ack', 'sync', 'sig']);   // sig: the Pi's own signal readings
  const sensorPkts = packets.filter(p => !NON_SENSOR.has(p.t));
  const counts = {};
  for (const p of sensorPkts) counts[p.t] = (counts[p.t] || 0) + 1;

  const all = Object.keys(counts);
  const recentCutoff = Math.max(1, Math.floor(sensorPkts.length * 3 / 4));
  const recentTypes = new Set(sensorPkts.slice(recentCutoff).map(p => p.t));
  const missing = all.filter(t => !recentTypes.has(t));

  const ok = missing.length === 0 && all.length > 0;
  setBadge(el, ok ? 'badge-green' : all.length === 0 ? 'badge-gray' : 'badge-amber',
           ok ? 'all online' : all.length === 0 ? 'no data' : `${missing.length} absent`);

  if (all.length === 0) {
    cardBody(el).innerHTML = '<div class="no-data">No sensor packets found</div>';
    return;
  }

  const rows = all.sort().map(t => {
    const gone = missing.includes(t);
    const dot  = gone ? '#d29922' : '#3fb950';
    return `<div class="health-row">
      <div class="health-dot" style="background:${dot}"></div>
      <span class="health-name">${t}</span>
      <span class="health-count">${counts[t]}</span>
      ${gone ? '<span class="card-badge badge-amber" style="font-size:9px">absent</span>' : ''}
    </div>`;
  }).join('');

  cardBody(el).innerHTML = rows;
}

function renderSystem(el, rtLatest, lastTs, seqLatest) {
  let html = '';
  if (rtLatest) {
    html += `<div class="mini-metric" style="margin-bottom:8px">
      <div class="mini-label">RADIO MODULE TEMP</div>
      <div class="mini-value" style="color:${tempColor(rtLatest.tmp)}">${formatTemp(rtLatest.tmp).toFixed(1)} ${tempUnitLabel()}</div>
    </div>`;
  }
  if (lastTs) {
    const ago = minutesAgo(lastTs);
    html += `<div class="mini-metric" style="margin-bottom:8px">
      <div class="mini-label">LAST PACKET TIMESTAMP</div>
      <div class="mini-value" style="font-size:13px">${lastTs}</div>
      ${ago ? `<div class="sub-value" style="margin-top:4px">${ago}</div>` : ''}
    </div>`;
  }
  if (seqLatest !== null) {
    html += `<div class="mini-metric">
      <div class="mini-label">SEQUENCE NUMBER</div>
      <div class="mini-value">${seqLatest}</div>
    </div>`;
  }
  if (!html) html = '<div class="no-data">No data</div>';
  cardBody(el).innerHTML = html;
}

// ── Load + parse ──────────────────────────────────────────────────────────────

function withKnownTs(packets) {
  return packets.filter(p => p.ts && p.ts !== 'unknown');
}

// A local "YYYY-MM-DDTHH:MM:SS", the form the Pi's timestamps take.
function localIso(date) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T` +
         `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// Merge newly arrived packets into the ones held: no duplicates (a manual
// poll's packets come round again from /api/data), oldest first, nothing
// older than the data window, at most WINDOW of them.
function mergePackets(held, fresh) {
  const byKey = new Map();
  for (const p of held.concat(fresh)) byKey.set(`${p.ts}|${p.n}|${p.t}`, p);
  const since = localIso(new Date(piNowMs() - DATA_WINDOW_MINUTES * 60000));
  return [...byKey.values()].filter(p => p.ts >= since)
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)).slice(-WINDOW);
}

// The first load takes the whole data window; after that, each refresh asks
// /api/data only for the rows added since the last (its "cursor"), which is
// a few packets rather than hours of them. An API too old to give a cursor
// just gets the whole window every time, as before.
let dataCursor = null;
let lastFreshPackets = [];   // what the last refresh brought (for the analysis panel's Live data)

async function loadData() {
  try {
    const url = dataCursor == null
      ? `${API_BASE}/api/data?minutes=${DATA_WINDOW_MINUTES}`
      : `${API_BASE}/api/data?after=${dataCursor}`;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(resp.status);
    const data = await resp.json();
    if (data.status !== 'ok') throw new Error(data.error || 'unknown API error');
    const fresh = withKnownTs(data.packets);
    const first = dataCursor == null;
    dataCursor = data.cursor ?? null;
    lastFreshPackets = first ? [] : fresh;
    return first ? mergePackets([], fresh) : mergePackets(currentPackets, fresh);
  } catch (e) {
    document.getElementById('node-status').innerHTML =
      '<span class="node-status-error">error: cannot load data</span>';
    return null;
  }
}

// Each node's last storage report from /api/node_info ({"<node>": {ub, fb,
// tb, at}}) — radio_nodes.py refreshes it hourly. Kept from the last successful
// fetch if a later one fails, since it changes slowly anyway.
let nodeStorage = {};

// The Pi's own health (/api/pi_health, pi_health.py): kept from the last
// successful fetch, like the node info.
let piHealth = null;

async function loadPiHealth() {
  try {
    const resp = await fetch(`${API_BASE}/api/pi_health`);
    if (!resp.ok) throw new Error(resp.status);
    const data = await resp.json();
    if (data.status === 'ok') piHealth = data;
  } catch (e) {
    console.warn('[pi] /api/pi_health failed, keeping the last one', e);
  }
}

async function loadNodeInfo() {
  try {
    const resp = await fetch(`${API_BASE}/api/node_info`);
    if (!resp.ok) throw new Error(resp.status);
    const data = await resp.json();
    if (data.status === 'ok') {
      nodeStorage = data.nodes || {};
      const piNow = data.now ? new Date(data.now.replace('T', ' ')).getTime() : NaN;
      piClockOffsetMs = Number.isNaN(piNow) ? 0 : piNow - Date.now();
    }
  } catch (e) {
    console.warn('[nodes] /api/node_info failed, keeping last storage report', e);
  }
}

function getLatest(packets, type) {
  for (let i = packets.length - 1; i >= 0; i--) {
    if (packets[i].t === type) return packets[i];
  }
  return null;
}

function getHistory(packets, type, key, n = 40) {
  const vals = packets.filter(p => p.t === type && key in p).map(p => p[key]);
  return vals.slice(-n);
}

function getLastTs(packets) {
  for (let i = packets.length - 1; i >= 0; i--) {
    if (packets[i].ts) return packets[i].ts;
  }
  return null;
}

// Every card below works on one node's packets at a time — the same sensor
// type (batt, sht, s0...) exists on more than one node, so mixing them would
// silently blend two different physical sensors into one reading.
function groupByNode(packets) {
  const byNode = {};
  for (const p of packets) {
    if (p.n == null) continue;
    (byNode[p.n] ||= []).push(p);
  }
  return byNode;
}

// ── Freshness ─────────────────────────────────────────────────────────────────
// Nodes are polled about once a minute, so a couple of minutes without a
// packet is still normal; ten minutes means something's wrong.

function freshness(lastTs) {
  if (!lastTs) return 'offline';
  const diff = stampAgeMs(lastTs) / 1000;
  if (Number.isNaN(diff)) return 'offline';
  if (diff < 150) return 'fresh';
  if (diff < 600) return 'stale';
  return 'offline';
}

// If a node is asleep (see SleepScheduler on the Pi), the time it wakes;
// otherwise null. A sleeping node has its radio off, so going quiet is
// expected rather than a fault.
function sleepUntil(n) {
  const s = nodeStorage[String(n)]?.sleep_until;
  return s && stampAgeMs(s) < 0 ? s : null;
}

function statusDot(state) {
  return `<span class="status-dot ${state === 'fresh' ? '' : state}"></span>`;
}

// One chip per node in the header: its own status dot and time since its
// last packet. Clicking one opens (or closes) that node's details row.
// The Pi's chip, beside the title: its power from its Witty Pi UPS
// (node_info.json's node 0 "power", every 30 s) and its health
// (/api/pi_health). Green on its USB supply, amber on battery (with when
// the power went and a rough time left) or with a health warning, red when
// close to the shutdown voltage or if garden-api hasn't heard from the
// Witty Pi lately. Click it for the Pi's row.
function piPowerChip() {
  const p = nodeStorage[String(PI_NODE)]?.power;
  const warnings = piHealth?.warnings || [];
  const open = openNodePanels.includes(String(PI_NODE));
  const button = (state, text, detail) => `<button type="button" class="node-chip pi-chip${open ? ' open' : ''}"
      style="--node-color:${PI_INFO.color}" onclick="toggleNodePanel(${PI_NODE})" aria-expanded="${open}"
      title="Raspberry Pi — ${detail}${warnings.length ? ' · ' + warnings.join(' · ') : ''}. Click for details.">
    ${statusDot(state)}<span class="node-chip-name">Pi</span>${text}</button>`;
  if (!p) {
    if (!piHealth) return '';
    return button(warnings.length ? 'stale' : 'fresh',
                  warnings.length ? `${warnings.length} warning${warnings.length > 1 ? 's' : ''}` : 'ok',
                  'no Witty Pi power reading yet');
  }
  // Its age on the Pi's own clock, so a Pi clock that's off doesn't make it look stale
  const ageMin = stampAgeMs(p.at) / 60000;
  const skewMin = piClockSkewMin();
  const clockNote = Math.abs(skewMin) >= 2
    ? ` · the Pi's clock is ${Math.abs(skewMin)} min ${skewMin < 0 ? 'behind' : 'ahead of'} this device's` : '';
  let state, text, detail;
  if (!(ageMin < 3)) {
    state = 'offline'; text = 'power unknown';
    detail = `no Witty Pi reading since ${String(p.at).replace('T', ' ')}`;
  } else if (p.on_battery) {
    const low = typeof p.vbat === 'number' && p.vbat - p.low_voltage < 0.15;
    state = low ? 'offline' : 'stale';
    text = `on battery ${typeof p.vbat === 'number' ? p.vbat.toFixed(2) + ' V' : ''}`
      + (typeof p.minutes_left === 'number' ? ` · ~${p.minutes_left >= 90 ? Math.round(p.minutes_left / 60) + ' h' : p.minutes_left + ' min'} left` : '');
    detail = `on its Witty Pi battery since ${String(p.since || '').replace('T', ' ')}; it shuts down cleanly at ${p.low_voltage} V`;
  } else {
    state = warnings.length ? 'stale' : 'fresh';
    // (the extras give way on a phone, where the chip shares the title's line)
    text = `${p.vout.toFixed(2)} V<span class="pi-chip-extra">${p.charge === 'charging' ? ' · charging' : ''}`
      + (warnings.length ? ` · ${warnings.length} warning${warnings.length > 1 ? 's' : ''}` : '') + '</span>';
    detail = `on its USB supply: ${p.vout.toFixed(2)} V, ${p.iout.toFixed(2)} A` + (p.charge ? `, battery ${p.charge}` : '');
  }
  const temp = typeof p.tmp === 'number' ? ` · Witty Pi ${formatTemp(p.tmp).toFixed(1)} ${tempUnitLabel()}` : '';
  return button(state, text, detail + temp + clockNote);
}

function durationText(s) {
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min`;
  return `${Math.floor(s / 86400)} d ${Math.round(s % 86400 / 3600)} h`;
}

// The Pi 3B slows itself down at 80 °C
function cpuTempColor(c) {
  return c >= 75 ? 'var(--red)' : c >= 65 ? 'var(--amber)' : 'var(--green)';
}

function signalColor(dbm) {
  return dbm >= -80 ? 'var(--green)' : dbm >= -90 ? 'var(--amber)' : 'var(--red)';
}
function signalWord(dbm) {
  return dbm >= -80 ? 'strong' : dbm >= -90 ? 'fair' : 'weak';
}

// ── The Pi's row ──────────────────────────────────────────────────────────────
// Opened from the Pi chip: its power and vitals across the top, how
// strongly each node's radio reaches it, and its health (services, power
// supply, temperature, storage, clock).

function renderPiPanel(panel, byNode) {
  const p = nodeStorage[String(PI_NODE)]?.power;
  const h = piHealth || {};
  const warnings = h.warnings || [];
  const pct = (part, whole) => whole ? `${Math.round(100 * part / whole)}%` : '–';

  const power = !p ? '–'
    : p.on_battery ? `<span style="color:var(--amber)">battery ${typeof p.vbat === 'number' ? p.vbat.toFixed(2) + ' V' : ''}</span>`
    : `${p.vout.toFixed(2)} V · ${p.iout.toFixed(2)} A`;
  const metrics = [
    ['POWER', power],
    ['UPS BATTERY', p ? (p.on_battery ? (typeof p.minutes_left === 'number' ? `~${p.minutes_left} min left` : 'discharging')
                                       : (p.charge || '–')) : '–'],
    ['CPU TEMP', typeof h.cpu_temp === 'number'
      ? `<span style="color:${cpuTempColor(h.cpu_temp)}">${formatTemp(h.cpu_temp).toFixed(1)} ${tempUnitLabel()}</span>` : '–'],
    ['LOAD', typeof h.load === 'number' ? `${h.load.toFixed(2)}${h.cpus ? ` of ${h.cpus}` : ''}` : '–'],
    ['MEMORY FREE', h.memory ? `${pct(h.memory.available, h.memory.total)} of ${formatBytes(h.memory.total)}` : '–'],
    ['SD CARD FREE', h.disk ? `${formatBytes(h.disk.free)} of ${formatBytes(h.disk.total)}` : '–'],
    ['UP FOR', typeof h.uptime_s === 'number' ? durationText(h.uptime_s) : '–'],
  ];
  const skewMin = piClockSkewMin();
  const zoneHours = piZoneShiftMs() / 3600000;
  const clock = h.clock_synced === false ? 'clock not synced to internet time'
    : h.clock_synced ? 'clock synced' : 'clock: unknown';
  const note = [
    clock + (Math.abs(skewMin) >= 2 ? ` (${Math.abs(skewMin)} min ${skewMin < 0 ? 'behind' : 'ahead of'} this device)` : ''),
    zoneHours ? `times shown are the Pi's, ${Math.abs(zoneHours)} h ${zoneHours > 0 ? 'ahead of' : 'behind'} this device` : null,
    h.now ? `health checked ${minutesAgo(h.now)}` : 'no health report yet',
    typeof h.db_bytes === 'number' ? `sensors.db ${formatBytes(h.db_bytes)}` : null,
  ].filter(Boolean).join(' · ');
  const state = !p && !piHealth ? 'offline'
    : p?.on_battery || warnings.length ? 'stale' : 'fresh';

  panel.querySelector('.node-panel-title').innerHTML = `
    ${statusDot(state)}
    <span class="node-row-name">${PI_INFO.name}</span>
    <span class="node-row-ago">${warnings.length ? `${warnings.length} warning${warnings.length > 1 ? 's' : ''}` : piHealth ? 'all good' : ''}</span>
    <div class="node-row-note">${note}</div>`;
  panel.querySelector('.node-metrics').innerHTML = metrics.map(([label, value]) => `<div>
    <div class="mini-label">${label}</div>
    <div class="node-metric-value">${value}</div>
  </div>`).join('');

  // Each node's link: its radio signal (SignalWatch's 5-minute averages,
  // and the weakest), or Wi-Fi and when it was last heard
  const links = document.getElementById(`node-panel-${PI_NODE}-links`);
  const ids = knownNodeIds(Object.keys(byNode)).filter(n => n !== PI_NODE);
  let weakCount = 0, heardCount = 0;
  const rows = ids.map(n => {
    const info = nodeInfo(n);
    const store = nodeStorage[String(n)] || {};
    const np = byNode[n] || [];
    const sigs = np.filter(q => q.t === 'sig' && typeof q.rssi === 'number');
    const lastTs = getLastTs(np);
    const rssi = typeof store.rssi_dbm === 'number' ? store.rssi_dbm : null;
    const onRadio = info.link !== 'wifi';
    const heardAgo = minutesAgo(store.rssi_at);
    // A radio reading more than an hour old says little about the link now
    const current = rssi !== null && store.rssi_at && stampAgeMs(store.rssi_at) < 3600e3;
    let dot, reading, detail;
    if (rssi !== null && (onRadio || current)) {
      dot = current ? signalColor(rssi) : 'var(--muted)';
      if (current) { heardCount++; if (rssi < -80) weakCount++; }
      reading = `<span style="color:${current ? signalColor(rssi) : 'var(--muted)'}">${rssi} dBm ${signalWord(rssi)}</span>`;
      const avg = sigs.length > 1 ? Math.round(sigs.reduce((a, q) => a + q.rssi, 0) / sigs.length) : null;
      const weakest = sigs.length ? Math.min(...sigs.map(q => typeof q.weakest === 'number' ? q.weakest : q.rssi))
        : store.rssi_weakest_dbm;
      detail = [avg !== null ? `avg ${avg}` : null, typeof weakest === 'number' ? `weakest ${weakest}` : null,
                heardAgo ? `heard ${heardAgo}` : null].filter(Boolean).join(' · ');
    } else if (onRadio) {
      dot = 'var(--muted)';
      reading = '<span style="color:var(--muted)">not heard</span>';
      detail = lastTs ? `last packet ${minutesAgo(lastTs)}` : 'no packets in view';
    } else {
      dot = lastTs && freshness(lastTs) === 'fresh' ? 'var(--teal)' : 'var(--muted)';
      reading = '<span style="color:var(--teal)">Wi-Fi</span>';
      detail = (lastTs ? `last packet ${minutesAgo(lastTs)}` : 'no packets in view')
        + (rssi !== null && heardAgo ? ` · radio ${rssi} dBm ${heardAgo}` : '');
    }
    return `<div class="pi-link" style="--node-color:${info.color}">
      <span class="health-dot" style="background:${dot}"></span>
      <span class="pi-link-name">${info.short}</span>
      <span>${reading}</span>
      <span class="pi-link-detail">${detail}</span>
    </div>`;
  });
  setBadge(links, !heardCount ? 'badge-gray' : weakCount ? 'badge-amber' : 'badge-green',
           !heardCount ? 'none heard' : weakCount ? `${weakCount} below strong` : `${heardCount} strong`);
  cardBody(links).innerHTML = rows.join('') || '<div class="no-data">No nodes</div>';

  // Its health: services, power supply, temperature, storage, clock
  const health = document.getElementById(`node-panel-${PI_NODE}-health`);
  if (!piHealth) {
    setBadge(health, 'badge-gray', 'no report');
    cardBody(health).innerHTML = '<div class="no-data">No health report from the Pi yet</div>';
    return;
  }
  const row = (label, value, level = 'ok') => `<div class="health-row">
    <div class="health-dot" style="background:${level === 'bad' ? 'var(--red)' : level === 'warn' ? 'var(--amber)' : 'var(--green)'}"></div>
    <span class="health-name">${label}</span>
    <span class="health-count ${level === 'ok' ? '' : level}">${value}</span>
  </div>`;
  const items = Object.entries(h.services || {}).map(([name, s]) =>
    row(name.replace(/^garden-/, ''), s, s === 'active' ? 'ok' : 'bad'));
  if (typeof h.throttled === 'number') {
    const now = h.throttled & 0xF, before = h.throttled >> 16 & 0xF;
    items.push(row('supply', now & 1 ? 'under-voltage' : now ? 'throttled' : before & 1 ? 'sagged since boot' : 'steady',
                   now ? 'bad' : before ? 'warn' : 'ok'));
  }
  if (typeof h.cpu_temp === 'number') {
    items.push(row('cpu', `${formatTemp(h.cpu_temp).toFixed(0)} ${tempUnitLabel()}`,
                   h.cpu_temp >= 75 ? 'bad' : h.cpu_temp >= 65 ? 'warn' : 'ok'));
  }
  if (h.disk?.total) {
    const free = h.disk.free / h.disk.total;
    items.push(row('sd card', `${Math.round(100 * free)}% free`, free < 0.10 ? 'bad' : free < 0.20 ? 'warn' : 'ok'));
  }
  if (h.memory?.total) {
    const free = h.memory.available / h.memory.total;
    items.push(row('memory', `${Math.round(100 * free)}% free`, free < 0.10 ? 'bad' : free < 0.20 ? 'warn' : 'ok'));
  }
  if (typeof h.clock_synced === 'boolean') {
    items.push(row('clock', h.clock_synced ? 'synced' : 'not synced', h.clock_synced ? 'ok' : 'bad'));
  }
  if (p) {
    items.push(row('ups', p.on_battery ? 'on battery' : 'on supply', p.on_battery ? 'warn' : 'ok'));
    if (typeof p.tmp === 'number') {
      items.push(row('witty pi', `${formatTemp(p.tmp).toFixed(0)} ${tempUnitLabel()}`, p.tmp >= 60 ? 'warn' : 'ok'));
    }
  }
  setBadge(health, warnings.length ? 'badge-amber' : 'badge-green',
           warnings.length ? `${warnings.length} warning${warnings.length > 1 ? 's' : ''}` : 'all good');
  cardBody(health).innerHTML = items.join('');
}

function renderNodeStatus(byNode) {
  const pi = document.getElementById('pi-status');
  if (pi) pi.innerHTML = piPowerChip();
  document.getElementById('node-status').innerHTML =
    knownNodeIds(Object.keys(byNode)).filter(n => n !== PI_NODE).map(n => {
    const info = nodeInfo(n);
    const lastTs = getLastTs(byNode[n] || []);
    const asleep = sleepUntil(n);
    const ago = lastTs ? (minutesAgo(lastTs) || lastTs) : 'no data';
    const text = asleep ? `asleep · wakes ${asleep.slice(11, 16)}` : ago;
    const open = openNodePanels.includes(String(n));
    return `<button type="button" class="node-chip${open ? ' open' : ''}" style="--node-color:${info.color}"
                  onclick="toggleNodePanel(${n})" aria-expanded="${open}"
                  title="${info.name} — last packet ${lastTs || 'none in the last 6 hours'}. Click for details.">
      ${statusDot(asleep ? 'asleep' : freshness(lastTs))}<span class="node-chip-name">${info.short}</span>${text}
    </button>`;
  }).join('');
}

function formatBytes(b) {
  if (b == null) return '–';
  if (b < 1024) return `${b} B`;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  return `${(b / 1024 ** 3).toFixed(1)} GB`;
}

// A fuel gauge reports charge % as well as voltage; a power monitor reports
// voltage and the current flowing, which is all it can say about a battery.
function batteryReading(p) {
  if (!p) return '–';
  const v = `${(p.v ?? 0).toFixed(2)} V`;
  if (p.soc != null) return `${p.soc.toFixed(0)}% · ${v}`;
  if (p.ma != null) return `${v} · ${p.ma.toFixed(0)} mA`;
  return v;
}

// ── Node details rows ─────────────────────────────────────────────────────────
// Opened from a node's chip in the header: a full-width row under it with
// when the node last reported, its battery, how much logged data is waiting
// for the next sync, its radio/system readout and its sensor health. Rows
// stack in the order they were opened; which are open is remembered per
// browser.

const OPEN_NODES_KEY = 'gardenDashboardOpenNodes';
let openNodePanels = (function () {
  try {
    const saved = JSON.parse(localStorage.getItem(OPEN_NODES_KEY));
    return Array.isArray(saved) ? saved.map(String) : [];
  } catch (e) { return []; }
})();
let lastByNode = {};   // the latest render's packets per node, to redraw a row opened between refreshes

function toggleNodePanel(n) {
  const id = String(n);
  const i = openNodePanels.indexOf(id);
  if (i >= 0) openNodePanels.splice(i, 1); else openNodePanels.push(id);
  try { localStorage.setItem(OPEN_NODES_KEY, JSON.stringify(openNodePanels)); } catch (e) { /* non-fatal */ }
  renderNodeStatus(lastByNode);
  renderNodePanels(lastByNode);
}

function nodePanelSection(id, title, chip) {
  return `<div class="node-panel-section" id="${id}">
    <div class="card-header">
      <span class="card-title">${title}</span>
      ${chip}
    </div>
    <div class="card-body"></div>
  </div>`;
}

function renderNodePanels(byNode) {
  const box = document.getElementById('node-panels');
  if (!box) return;
  box.querySelectorAll(':scope > .node-panel').forEach(p => {
    if (!openNodePanels.includes(p.dataset.node)) p.remove();
  });
  for (const id of openNodePanels) {
    const n = Number(id);
    const info = nodeInfo(n);
    const np = byNode[n] || [];
    let panel = document.getElementById(`node-panel-${n}`);
    if (n === PI_NODE) {
      if (!panel) {
        panel = document.createElement('section');
        panel.className = 'panel node-card node-panel pi-panel';
        panel.id = `node-panel-${n}`;
        panel.dataset.node = id;
        panel.innerHTML = `
          <div class="node-panel-head">
            <div class="node-panel-title"></div>
            <div class="node-metrics"></div>
            <div class="node-panel-tools">
              <button type="button" class="panel-close" onclick="toggleNodePanel(${n})" title="Close">✕</button>
            </div>
          </div>
          <div class="node-panel-body">
            ${nodePanelSection(`node-panel-${n}-links`, 'Radio Links', '<span class="card-badge badge-gray">–</span>')}
            ${nodePanelSection(`node-panel-${n}-health`, 'Pi Health', '<span class="card-badge badge-gray">–</span>')}
          </div>`;
      }
      box.appendChild(panel);
      panel.style.setProperty('--node-color', info.color);
      renderPiPanel(panel, byNode);
      continue;
    }
    if (!panel) {
      const wifi = info.link === 'wifi';
      panel = document.createElement('section');
      panel.className = 'panel node-card node-panel';
      panel.id = `node-panel-${n}`;
      panel.dataset.node = id;
      // The title and readings are redrawn every refresh; the color picker
      // and close button are made once, so an open color picker isn't lost.
      panel.innerHTML = `
        <div class="node-panel-head">
          <div class="node-panel-title"></div>
          <div class="node-metrics"></div>
          <div class="node-panel-tools">
            <button type="button" class="node-action-btn refresh-btn" id="refresh-btn-${n}" onclick="triggerRefresh(${n})"
                    title="Refresh: poll this node now, over its link in use" aria-label="Refresh"><span class="refresh-icon">↺</span></button>
            <button type="button" class="node-action-btn" id="ping-btn-${n}" onclick="runPingTest(${n})"
                    title="Ping this node 10 times, over its link in use">⇄ ping test</button>
            <label class="node-color" title="This node's color on the dashboard (kept in this browser)">
              <input type="color" class="node-color-picker" value="${info.color}"
                     oninput="setNodeColor(${n}, this.value, false)" onchange="setNodeColor(${n}, this.value)">
            </label>
            <button type="button" class="node-color-reset" onclick="setNodeColor(${n}, null)"
                    title="Back to the color from the node list"${id in nodeColorOverrides ? '' : ' hidden'}>↺</button>
            <button type="button" class="panel-close" onclick="toggleNodePanel(${n})" title="Close">✕</button>
          </div>
        </div>
        <div class="poll-progress" id="poll-progress-${n}" hidden aria-live="polite"></div>
        <div class="poll-progress ping-box" id="ping-box-${n}" hidden aria-live="polite"></div>
        <div class="node-panel-body">
          ${nodePanelSection(`node-panel-${n}-system`, wifi ? 'Wi-Fi &amp; System' : 'Radio &amp; System',
                             `<span class="node-badge">${wifi ? 'Wi-Fi' : 'RFM69'}</span>`)}
          ${nodePanelSection(`node-panel-${n}-health`, 'Sensor Health', '<span class="card-badge badge-gray">–</span>')}
        </div>`;
    }
    box.appendChild(panel);   // keeps the rows in the order they were opened
    panel.style.setProperty('--node-color', info.color);

    const lastTs = getLastTs(np);
    const asleep = sleepUntil(n);
    const battery = info.battery || DEFAULT_BATTERY;
    const store = nodeStorage[id];
    // How strongly its radio packets reach the Pi (radio_nodes.py's SignalWatch)
    // The latest, and the average of the 5-minute readings in view ("sig")
    const sigs = np.filter(p => p.t === 'sig' && typeof p.rssi === 'number').map(p => p.rssi);
    const sigAvg = sigs.length ? Math.round(sigs.reduce((a, b) => a + b, 0) / sigs.length) : null;
    const signal = store && typeof store.rssi_dbm === 'number'
      ? `<span style="color:${store.rssi_dbm >= -80 ? 'var(--green)' : store.rssi_dbm >= -90 ? 'var(--amber)' : 'var(--red)'}">${store.rssi_dbm} dBm</span>`
        + ` <span class="node-row-ago">${store.rssi_dbm >= -80 ? 'strong' : store.rssi_dbm >= -90 ? 'fair' : 'weak'}`
        + `${sigs.length > 1 ? ` · ${sigAvg} avg (6 h)` : ''}</span>`
      : '–';
    const metrics = [
      ['LAST PACKET', lastTs ? lastTs.replace('T', ' ') : 'none in 6h'],
      ['RADIO SIGNAL', signal],
      [battery.label, batteryReading(getLatest(np, battery.type))],
      ['WAITING TO SYNC', store ? formatBytes(store.ub) : '–'],
      ['STORAGE FREE', store && store.tb ? `${formatBytes(store.fb)} of ${formatBytes(store.tb)}` : store ? 'no storage' : '–'],
    ];
    const reported = store?.at ? `storage reported ${minutesAgo(store.at) || store.at}` : 'no storage report yet';
    const why = store?.sleep_reason ? ` (${store.sleep_reason})` : '';   // e.g. a low battery's day sleep
    const off = Object.keys(sensorsOff(n));
    const note = (asleep
      ? `asleep until ${asleep.replace('T', ' ').slice(0, 16)}${why} — logging to storage, radio off · ${reported}`
      : reported) + ` · ${linkLabel(info)}` + (off.length ? ` · sensors offline: ${off.join(', ')}` : '');

    // The node's name, battery and storage share the top line with its color
    // picker and close button; radio/system and sensor health sit side by
    // side under it.
    panel.querySelector('.node-panel-title').innerHTML = `
      ${statusDot(asleep ? 'asleep' : freshness(lastTs))}
      <span class="node-row-name">${info.name}</span>
      <span class="node-row-ago">${lastTs ? minutesAgo(lastTs) || '' : 'no data in 6h'}</span>
      <div class="node-row-note">${note}</div>`;
    panel.querySelector('.node-metrics').innerHTML = metrics.map(([label, value]) => `<div>
      <div class="mini-label">${label}</div>
      <div class="node-metric-value">${value}</div>
    </div>`).join('');

    let seq = null;
    for (let i = np.length - 1; i >= 0; i--) if ('q' in np[i]) { seq = np[i].q; break; }
    renderSystem(document.getElementById(`node-panel-${n}-system`), getLatest(np, 'rt'), lastTs, seq);
    renderHealth(document.getElementById(`node-panel-${n}-health`), np);
  }
}

// ── Weather row ──
// Folded away by clicking its title; remembered per browser.
const WEATHER_FOLDED_KEY = 'gardenDashboardWeatherFolded';

function setWeatherFolded(folded) {
  const panel = document.getElementById('weather-panel');
  if (!panel) return;
  panel.classList.toggle('collapsed', folded);
  document.getElementById('weather-toggle')?.setAttribute('aria-expanded', String(!folded));
}

function toggleWeatherPanel() {
  const folded = !document.getElementById('weather-panel').classList.contains('collapsed');
  setWeatherFolded(folded);
  try { localStorage.setItem(WEATHER_FOLDED_KEY, folded ? '1' : ''); } catch (e) { /* non-fatal */ }
}

function initWeatherToggle() {
  let folded = false;
  try { folded = localStorage.getItem(WEATHER_FOLDED_KEY) === '1'; } catch (e) { /* non-fatal */ }
  setWeatherFolded(folded);
}

// ── Sensor cards ──────────────────────────────────────────────────────────────
// One card per sensor per node, created the first time that node reports it.
// `types` are the packet types the card covers (null = every node gets one);
// `badge` cards show a status badge, the rest a fixed chip label.

// Any node can send any of these, so nothing here is tied to a node: soil
// sensors and power monitors are numbered (s0, s1, ... and pw0, pw1, ...)
// however many there are, and "soil" is the M0's name for its one soil
// sensor before it used s0.
const SOIL_TYPE = /^(s\d+|soil)$/;
const POWER_TYPE = /^pw\d+$/;

// Packet types shown somewhere other than a sensor card: radio/system and
// signal in the node's details row, the Pi's power in its header chip (the
// node's battery type, batt or vbat, is in its details row too).
const SHOWN_ELSEWHERE = new Set(['rt', 'sig', 'pipwr', 'ts', 'sync', 'sync_ack']);

const SENSOR_CARDS = [
  { kind: 'batt',   title: 'Lipo',                   match: t => t === 'batt',         badge: true },
  { kind: 'sht',    title: 'Temperature & Humidity', match: t => t === 'sht',          label: 'SHT40' },
  { kind: 'voc',    title: 'Air Quality (VOC)',      match: t => t === 'voc',          badge: true },
  { kind: 'uv',     title: 'UV & Light',             match: t => t === 'uv',           label: 'LTR390' },
  { kind: 'soil',   title: 'Soil Sensors',           match: t => SOIL_TYPE.test(t),    label: 'Seesaw', several: true },
  { kind: 'power',  title: 'Battery',                match: t => POWER_TYPE.test(t),   badge: true, several: true },
  // Anything else a node sends (a sensor added later, or one only another
  // node usually has): its latest values, so no reading is ever invisible
  { kind: 'other',  title: 'Other Sensors',          match: (t, n) => isOtherSensor(t, n), label: 'raw', several: true },
];
// Sensor health and radio/system aren't cards: they're in each node's details
// row (renderNodePanels).

function isOtherSensor(t, n) {
  if (SHOWN_ELSEWHERE.has(t) || t === (nodeInfo(n).battery || DEFAULT_BATTERY).type) return false;
  return !SENSOR_CARDS.some(s => s.kind !== 'other' && s.match(t, n));
}

// Numbered types in slot order (s2 before s10), the unnumbered one first
function bySlot(a, b) {
  const num = t => { const m = /\d+$/.exec(t); return m ? Number(m[0]) : -1; };
  return num(a) - num(b) || (a < b ? -1 : a > b ? 1 : 0);
}

// Readable names for packet types and keys (the analysis panel's labels for
// fields it has no entry for, and the Other Sensors card)
const SENSOR_TYPE_NAMES = {
  soil: 'Soil', sht: 'Ambient', uv: 'UV & Light', voc: 'VOC', batt: 'Lipo', vbat: 'Board',
  rt: 'Radio', sig: 'Radio Signal', pipwr: 'Pi Power',
};
const SENSOR_KEY_NAMES = {
  m: 'Moisture', tmp: 'Temp', rh: 'Humidity', lux: 'Light (lux)', uvi: 'UV Index', uv: 'UV (raw)',
  voc: 'VOC (raw)', soc: '%', v: 'Voltage', ma: 'Current', mw: 'Wattage', rssi: 'dBm',
  weakest: 'Weakest (dBm)', vout: 'Supply Voltage', iout: 'Current (A)', vbat: 'Battery Voltage',
  on_battery: 'On Battery (1 = yes)', charging: 'Charging (1 = yes)',
};
function sensorTypeName(t) {
  if (SENSOR_TYPE_NAMES[t]) return SENSOR_TYPE_NAMES[t];
  let m = /^s(\d+)$/.exec(t);
  if (m) return `Soil ${m[1]}`;
  m = /^pw(\d+)$/.exec(t);
  return m ? `Battery ${m[1]}` : t;
}
function sensorKeyName(k) { return SENSOR_KEY_NAMES[k] || k; }

function sensorCardId(kind, node) { return `card-${kind}-n${node}`; }

function ensureSensorCard(spec, node) {
  const id = sensorCardId(spec.kind, node);
  const existing = document.getElementById(id);
  if (existing) return existing;

  const info = nodeInfo(node);
  const el = document.createElement('div');
  el.className = 'card node-card';
  el.id = id;
  el.dataset.node = node;
  el.style.setProperty('--node-color', info.color);
  el.innerHTML = `
    <div class="card-header">
      <div class="card-heading">
        <span class="card-title">${spec.title}</span>
        <span class="node-tag">${info.name}</span>
      </div>
      ${spec.badge ? '<span class="card-badge badge-gray">–</span>' : `<span class="node-badge">${spec.label}</span>`}
    </div>
    <div class="card-body"><div class="no-data">No data</div></div>`;
  addCardToLayout(el);
  return el;
}

function renderSensorCard(el, kind, np) {
  switch (kind) {
    case 'batt':
      return renderBattery(el, getLatest(np, 'batt'), getHistory(np, 'batt', 'soc'));
    case 'sht':
      return renderSHT(el, getLatest(np, 'sht'), getHistory(np, 'sht', 'tmp'), getHistory(np, 'sht', 'rh'));
    case 'voc':
      return renderVOC(el, getLatest(np, 'voc'), getHistory(np, 'voc', 'voc'));
    case 'uv':
      return renderUV(el, getLatest(np, 'uv'), getHistory(np, 'uv', 'lux'));
    case 'soil':
      return renderSoil(el, latestOfEach(np, t => SOIL_TYPE.test(t)));
    case 'power':
      return renderPower(el, latestOfEach(np, t => POWER_TYPE.test(t)));
    case 'other':
      return renderOther(el, latestOfEach(np, t => isOtherSensor(t, el.dataset.node)));
  }
}

// { type: its latest packet } for each matching type in view, in slot order
function latestOfEach(np, match) {
  const out = {};
  for (const t of [...new Set(np.map(p => p.t))].filter(match).sort(bySlot)) out[t] = getLatest(np, t);
  return out;
}

const PACKET_META = new Set(['n', 't', 'ts', 'q']);

function formatSensorValue(key, v) {
  if (typeof v !== 'number') return String(v);
  if (key === 'tmp') return `${formatTemp(v).toFixed(1)}${tempUnitLabel()}`;
  return Number.isInteger(v) ? String(v) : String(+v.toPrecision(4));
}

function renderOther(el, latest) {
  const types = Object.keys(latest);
  if (!types.length) {
    cardBody(el).innerHTML = '<div class="no-data">No data</div>';
    return;
  }
  cardBody(el).innerHTML = types.map(t => {
    const p = latest[t];
    const rows = Object.keys(p).filter(k => !PACKET_META.has(k)).map(k => `<div class="other-row">
        <span class="other-key">${sensorKeyName(k)}</span><span class="other-val">${formatSensorValue(k, p[k])}</span>
      </div>`).join('');
    return `<div class="other-sensor">
      <div class="other-title">${sensorTypeName(t)}${sensorTypeName(t) !== t ? ` <span class="other-type">${t}</span>` : ''}
        <span class="other-ago">${minutesAgo(p.ts) || ''}</span></div>${rows}</div>`;
  }).join('');
}

// ── Sensors a node has taken offline ──────────────────────────────────────────
// A node stops reading a sensor that keeps failing or dragging (a corroded
// connector, say: circuitpython/sensor_guard.py) and tells the Pi, which
// keeps them in node_info.json as sensors_off: {name: since}. Each one's
// card gets a banner over its last readings; one offline long enough to
// have none in view still gets its card, so it isn't silently missing.

function sensorsOff(n) { return nodeStorage[String(n)]?.sensors_off || {}; }

function markOfflineSensors(byNode) {
  document.querySelectorAll('.sensor-offline').forEach(b => b.remove());
  for (const id of Object.keys(nodeStorage)) {
    const n = Number(id);
    const off = sensorsOff(n);
    for (const spec of SENSOR_CARDS) {
      const names = Object.keys(off).filter(t => spec.match(t, n));
      if (!names.length) continue;
      const el = ensureSensorCard(spec, n);
      if (!(byNode[n] || []).some(p => spec.match(p.t, n))) {
        cardBody(el).innerHTML = '<div class="no-data">No readings</div>';
      }
      if (spec.badge) setBadge(el, 'badge-red', 'offline');
      const since = names.map(t => off[t]).sort()[0].replace('T', ' ').slice(0, 16);
      const which = spec.several ? ` (${names.join(', ')})` : '';
      cardBody(el).insertAdjacentHTML('afterbegin', `<div class="sensor-offline">
        <div class="sensor-offline-title">⚠ Offline${which} since ${since}</div>
        <div class="sensor-offline-note">It kept failing or dragging, so the node stopped reading it
          (a corroded connector?). It tries it again after 10 min, 30 min, then hourly, and it comes
          back by itself once it answers; restarting the node tries it straight away.</div>
      </div>`);
    }
  }
}

// ── Main refresh ─────────────────────────────────────────────────────────────

// currentPackets holds the last-loaded window in memory so a fresh poll
// result (from triggerRefresh) can be merged straight in and re-rendered
// without waiting for the next /api/data refresh.
let currentPackets = [];

function renderAll(packets) {
  document.getElementById('packets-count').textContent = packets.length;

  const byNode = groupByNode(packets);
  lastByNode = byNode;
  renderNodeStatus(byNode);
  renderNodePanels(byNode);

  for (const node of Object.keys(byNode).map(Number).sort((a, b) => a - b)) {
    const np = byNode[node];
    for (const spec of SENSOR_CARDS) {
      if (!np.some(p => spec.match(p.t, node))) continue;
      renderSensorCard(ensureSensorCard(spec, node), spec.kind, np);
    }
  }
  markOfflineSensors(byNode);
  updateGroupWidths();   // a display that just grew (more soil sensors) can widen its combined card
}

async function refresh() {
  const [packets] = await Promise.all([loadData(), loadNodeInfo(), loadPiHealth()]);
  if (!packets) return;

  // /api/data reads sensors.db directly, so unlike the old static-file
  // fetch there's no GitHub/Pages propagation lag to guard against here —
  // whatever comes back is already current as of the query.
  currentPackets = packets;
  renderAll(currentPackets);
  if (typeof onLivePackets === 'function') onLivePackets(lastFreshPackets);
}

// ── Manual refresh (live poll via Flask API, falls back to static reload) ────

// Refresh shows each step of the poll as it happens, from /api/poll_progress
// (sync_indoor.POLL_STEPS on the Pi): grey not started, teal under way,
// green done, amber done with a caveat (or sent again), red where it failed.
const POLL_STEPS = ['pi', 'sent', 'heard', 'data', 'saved'];
// Each step's label says where it's got to: what will happen (not started),
// what's happening (under way, or sent again), what happened (done), or
// what went wrong.
const POLL_STEP_LABELS = {
  pi:    { wait: 'Reach the Pi',     active: 'Reaching the Pi',            done: 'Reached the Pi',    failed: "Didn't reach the Pi" },
  sent:  { wait: 'Send to node',     active: 'Sending to node',            done: 'Sent to node',      failed: 'Not sent' },
  heard: { wait: 'Wait for answer',  active: 'Waiting for node to answer', done: 'Node answered',     failed: 'No answer' },
  data:  { wait: 'Receive readings', active: 'Receiving readings',         done: 'Readings received', warn: 'No readings',     failed: 'Readings cut off' },
  saved: { wait: 'Save readings',    active: 'Saving readings',            done: 'Readings saved',    warn: 'Nothing to save', failed: 'Not saved' },
};

function stepLabel(step, state) {
  const labels = POLL_STEP_LABELS[step];
  return labels[state === 'retry' ? 'active' : state] || labels.done;
}
const POLL_PROGRESS_MS = 400;
const pollProgressHide = {};   // node -> its timer to tidy a finished strip away

function escapeText(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// Progress the browser knows on its own: the first step at state, the rest not started.
function localPollProgress(state, note) {
  const steps = {};
  POLL_STEPS.forEach(s => { steps[s] = { state: 'wait' }; });
  steps.pi = { state, note };
  return { steps, end: state !== 'active' };
}

function hidePollProgress(nodeId) {
  clearTimeout(pollProgressHide[nodeId]);
  const el = document.getElementById(`poll-progress-${nodeId}`);
  if (el) el.hidden = true;
}

// Drawn in the node's row (renderNodePanels), under its buttons.
function renderPollProgress(nodeId, progress) {
  const el = document.getElementById(`poll-progress-${nodeId}`);
  if (!el) return;   // the row was closed meanwhile
  clearTimeout(pollProgressHide[nodeId]);
  const name = escapeText(nodeInfo(nodeId).name);
  const steps = progress.steps;
  const failed = POLL_STEPS.find(s => steps[s].state === 'failed');
  const warned = POLL_STEPS.find(s => steps[s].state === 'warn');
  const link = progress.link === 'wifi' ? ' over Wi-Fi' : progress.link === 'radio' ? ' over the radio' : '';
  let title, cls;
  if (failed) {
    title = `Couldn't refresh ${name}: ${escapeText(steps[failed].note || 'failed')}`;
    cls = 'is-failed';
  } else if (progress.end) {
    title = warned ? `${name} answered${link}, with no readings` : `${name} refreshed${link}`;
    cls = warned ? 'is-warn' : 'is-done';
  } else {
    title = `Refreshing ${name}${link}...`;
    cls = 'is-active';
  }
  if (progress.title) title = escapeText(progress.title);   // the browser's own words (e.g. cooldown)
  el.className = `poll-progress ${cls}`;
  el.innerHTML = `
    <div class="pp-head">
      <span class="pp-title">${title}</span>
      <button type="button" class="pp-close" onclick="hidePollProgress(${nodeId})" title="Close">×</button>
    </div>
    <ol class="pp-steps">${POLL_STEPS.map(s => {
      const step = steps[s] || { state: 'wait' };
      const time = typeof step.t === 'number' && step.state !== 'wait' ? `${step.t.toFixed(1)} s` : '';
      return `<li class="pp-step pp-${escapeText(step.state)}">
        <span class="pp-dot"></span>
        <span class="pp-label">${stepLabel(s, step.state)}</span>
        <span class="pp-note">${escapeText(step.note || '')}</span>
        <span class="pp-time">${time}</span>
      </li>`;
    }).join('')}</ol>`;
  el.hidden = false;
  // A clean refresh tidies itself away; anything else stays until closed.
  if (progress.end && !failed && (!warned || progress.title)) {
    pollProgressHide[nodeId] = setTimeout(() => hidePollProgress(nodeId), 6000);
  }
}

async function fetchPollProgress(rid) {
  try {
    const resp = await fetch(`${API_BASE}/api/poll_progress`, { cache: 'no-store' });
    const p = await resp.json();
    return p.id === rid ? p : null;   // someone else's refresh, or an old one
  } catch (e) {
    return null;   // skip this tick; the final answer still lands
  }
}

async function triggerRefresh(nodeId) {
  const btn = document.getElementById(`refresh-btn-${nodeId}`);
  if (!btn) return;
  btn.disabled = true;
  btn.classList.add('busy');   // the arrow spins
  const finish = () => { btn.classList.remove('busy'); btn.disabled = false; };

  // If API_BASE hasn't been set up, there's nothing to poll — just reload.
  if (!API_BASE || API_BASE.includes('YOURDOMAIN')) {
    await refresh();
    finish();
    return;
  }

  const rid = Math.random().toString(36).slice(2, 10);
  let progress = localPollProgress('active', 'sending...');
  renderPollProgress(nodeId, progress);

  let ended = false;
  const timer = setInterval(async () => {
    const p = await fetchPollProgress(rid);
    if (p && !ended) {
      progress = p;
      renderPollProgress(nodeId, p);
    }
  }, POLL_PROGRESS_MS);

  let resp, data;
  try {
    resp = await fetch(`${API_BASE}/api/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_id: nodeId, rid }),
    });
    data = await resp.json();
  } catch (e) {
    clearInterval(timer);
    console.error('poll request failed', e);
    renderPollProgress(nodeId, localPollProgress('failed', "couldn't reach the Pi's API"));
    finish();
    return;
  }
  clearInterval(timer);
  ended = true;

  if (resp.status === 429) {
    const wait = Math.ceil(data.retry_after || 5);
    renderPollProgress(nodeId, {
      ...localPollProgress('warn', `try again in ${wait} s`),
      title: `${nodeInfo(nodeId).name} was refreshed under 30 s ago`,
    });
    btn.classList.remove('busy');
    setTimeout(finish, wait * 1000);   // stays disabled until it may refresh again
    return;
  }

  // The Pi's last word on each step (the 400 ms ticks can miss the end).
  const last = await fetchPollProgress(rid);
  if (last) progress = last;
  if (!progress.end) {
    // An API without step-by-step progress (or it was lost): say what came back.
    progress = data.status === 'ok'
      ? { ...progress, end: true, steps: Object.fromEntries(POLL_STEPS.map(s => [s, { state: 'done' }])) }
      : localPollProgress('failed', data.status || 'failed');
  }
  renderPollProgress(nodeId, progress);

  if (data.status === 'ok' && Array.isArray(data.packets) && data.packets.length) {
    // Real sensor values are already here — render them immediately.
    currentPackets = mergePackets(currentPackets, withKnownTs(data.packets));
    renderAll(currentPackets);
  } else if (data.status === 'ok' || data.status === 'empty') {
    await refresh();   // the node answered; show whatever the Pi has
  }
  finish();
}

// ── Ping test: a box in the node's row, like Refresh's ──
// One dot per ping: grey not sent yet, teal on its way, green answered (its
// round trip in ms under it), red no answer. The box's edge is green for
// every pong, amber for most (70%+), red for fewer. It stays until closed.

function pingDots(results, count) {
  return `<ol class="ping-dots">${Array.from({ length: count }, (_, i) => {
    const r = results[i];
    const state = r ? (r.ok ? 'ok' : 'miss') : i === results.length ? 'active' : 'wait';
    // (answered pings only get their round trip with the final result)
    const rtt = !r ? '' : !r.ok ? '–' : r.rtt_ms != null ? Math.round(r.rtt_ms) : '';
    return `<li class="ping-dot pd-${state}" title="${r ? (r.ok ? `ping ${i + 1}: ${rtt} ms` : `ping ${i + 1}: no answer`) : ''}">
      <span class="pd-mark"></span><span class="pd-rtt">${rtt}</span></li>`;
  }).join('')}</ol>`;
}

function renderPingBox(nodeId, { title, cls, results = [], count = 10, summary = '' }) {
  const el = document.getElementById(`ping-box-${nodeId}`);
  if (!el) return;   // the row was closed meanwhile
  el.className = `poll-progress ping-box ${cls}`;
  el.innerHTML = `
    <div class="pp-head">
      <span class="pp-title">${title}</span>
      <button type="button" class="pp-close" onclick="hidePingBox(${nodeId})" title="Close">×</button>
    </div>
    ${count ? pingDots(results, count) : ''}
    ${summary ? `<div class="ping-summary">${summary}</div>` : ''}`;
  el.hidden = false;
}

function hidePingBox(nodeId) {
  const el = document.getElementById(`ping-box-${nodeId}`);
  if (el) el.hidden = true;
}

async function runPingTest(nodeId) {
  const btn = document.getElementById(`ping-btn-${nodeId}`);
  if (!btn) return;
  const name = escapeText(nodeInfo(nodeId).name);
  const link = linkLabel(nodeInfo(nodeId));
  const fail = why => renderPingBox(nodeId, { title: `Couldn't ping ${name}: ${why}`, cls: 'is-failed', count: 0 });

  if (!API_BASE || API_BASE.includes('YOURDOMAIN')) {
    fail('the API isn\'t set up');
    return;
  }
  btn.disabled = true;

  // While it runs, /api/ping_progress counts pings done and pongs back; each
  // tick's new pings are marked from those counts (answered ones first), and
  // the final answer replaces them with the real list.
  const live = [];
  renderPingBox(nodeId, { title: `Pinging ${name} ${link}...`, cls: 'is-active', results: live });
  const timer = setInterval(async () => {
    try {
      const p = await (await fetch(`${API_BASE}/api/ping_progress`, { cache: 'no-store' })).json();
      if (p.status !== 'running' || p.done <= live.length) return;
      let newHits = p.hits - live.filter(r => r.ok).length;
      while (live.length < Math.min(p.done, p.count)) live.push({ ok: newHits-- > 0, rtt_ms: null });
      renderPingBox(nodeId, { title: `Pinging ${name} ${link}...`, cls: 'is-active', results: live,
                              count: p.count, summary: `${p.hits} of ${p.done} answered so far` });
    } catch (e) {
      // Non-fatal — skip this tick; the final result still lands.
    }
  }, 300);

  try {
    const resp = await fetch(`${API_BASE}/api/ping_test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_id: nodeId }),
    });
    const data = await resp.json();
    clearInterval(timer);

    if (resp.status === 429) {
      renderPingBox(nodeId, { title: `${name} was pinged a moment ago: try again in ${Math.ceil(data.retry_after || 5)} s`,
                              cls: 'is-warn', count: 0 });
    } else if (data.status !== 'ok') {
      fail({
        timeout: 'no response',
        offline: 'not connected to the Pi over Wi-Fi',
        unavailable: "the Pi's Wi-Fi service (garden-wifi) isn't running",
      }[data.status] || 'the test failed');
    } else {
      const pct = data.hits / data.count;
      const rtts = (data.results || []).filter(r => r.ok && r.rtt_ms != null).map(r => r.rtt_ms);
      const summary = rtts.length
        ? `average ${Math.round(data.avg_rtt_ms)} ms · fastest ${Math.round(Math.min(...rtts))} ms · slowest ${Math.round(Math.max(...rtts))} ms`
          + (typeof data.avg_rssi_dbm === 'number' ? ` · signal ${data.avg_rssi_dbm} dBm` : '')
        : 'no pongs came back';
      renderPingBox(nodeId, {
        title: `${name}: ${data.hits}/${data.count} pongs ${link}`,
        cls: pct === 1 ? 'is-done' : pct >= 0.7 ? 'is-warn' : 'is-failed',
        results: data.results || [], count: data.count, summary,
      });
    }
  } catch (e) {
    clearInterval(timer);
    console.error('ping test failed', e);
    fail("couldn't reach the Pi's API");
  }
  btn.disabled = false;
}
// ── Live card customization (hide/show, reorder, combine) ──────────────────
// Real deployed site, not an Artifact, so localStorage is fair game here —
// persists per-browser across visits. Always on — no separate "customize
// mode" to step into first. Every card gets a drag handle (top-left) and a
// hide button (bottom-right), both low-opacity until hovered so they don't
// clutter normal viewing. Hidden cards disappear from the grid entirely and
// collapse into a small "hidden: ..." chip bar below it, so there's always
// a way back without needing a mode toggle. Separate from the analysis
// panel's Phase 2 "drag-and-drop multi-card" idea; this is only about the
// live sensor-reading cards at the top of the dashboard.
//
// Nothing moves until you let go. While dragging, a green bar on a card's
// left or right edge shows where the card will go; a dashed outline over
// the middle of a sensor card means it will be combined with that one.
// A combined card is the size of a normal card: one heading for the lot,
// and each node's display (a chip in the heading names each, in its color).
// Two nodes' soil sensors share one grid of gauges, each labelled with its
// node. Drag a chip out onto the edge of any card to give that display its
// own card again; a combined card left with one display goes back to a
// plain card.
//
// Sensor cards are created as their node's data arrives (see
// ensureSensorCard), so the layout works from whatever cards are in the grid
// right now rather than a fixed list. A saved order or combined card can
// name cards that aren't on the page yet (a node that hasn't reported this
// session); they slot into place when they appear.

// v2: cards became per-node, so a layout saved under the old single-card IDs
// doesn't carry over.
const CARD_PREFS_KEY = 'gardenDashboardCardPrefs.v2';
// Cards that have since left the grid (the Nodes and Weather cards became
// rows above it; health and radio/system went into the node rows): dropped
// from a saved layout as it loads.
const RETIRED_CARD = /^card-(nodes|weather|health-n\d+|system-n\d+)$/;

function cardKind(id) {
  const m = /^card-(\w+)-n(\d+)$/.exec(id);
  return m ? m[1] : null;
}
function cardNode(id) {
  const m = /^card-(\w+)-n(\d+)$/.exec(id);
  return m ? m[2] : null;
}
function kindSpec(kind) { return SENSOR_CARDS.find(s => s.kind === kind); }

function cardLabel(id) {
  const group = cardPrefs.groups.find(g => g.id === id);
  if (group) return group.members.map(cardLabel).join(' + ');
  const el = document.getElementById(id);
  if (el && isGroup(el)) return Array.from(groupMembersEl(el).children).map(c => cardLabel(c.id)).join(' + ');
  const spec = kindSpec(cardKind(id));
  return spec ? `${spec.title} · ${nodeInfo(cardNode(id)).short}` : id;
}

// Cards directly in the grid (combined cards count as one), and every card
// including the ones inside combined cards.
function gridCards() {
  return Array.from(document.getElementById('grid').querySelectorAll(':scope > .card'));
}
function allCards() {
  return Array.from(document.getElementById('grid').querySelectorAll('.card'));
}

function loadCardPrefs() {
  const empty = { order: [], hidden: [], groups: [] };
  try {
    const raw = localStorage.getItem(CARD_PREFS_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    const current = ids => (Array.isArray(ids) ? ids : []).filter(id => !RETIRED_CARD.test(id));
    return {
      order:  current(parsed.order),
      hidden: current(parsed.hidden),
      groups: (Array.isArray(parsed.groups) ? parsed.groups : [])
        .filter(g => g && typeof g.id === 'string' && Array.isArray(g.members))
        .map(g => ({ id: g.id, members: current(g.members) }))
        .filter(g => g.members.length >= 2),
    };
  } catch (e) {
    console.warn('[cards] failed to load saved layout, using default', e);
    return empty;
  }
}

function saveCardPrefs() {
  try {
    localStorage.setItem(CARD_PREFS_KEY, JSON.stringify(cardPrefs));
  } catch (e) {
    console.warn('[cards] failed to save layout', e);
  }
}

let cardPrefs = loadCardPrefs();

// Cards in the saved order first; any the saved order doesn't mention keep
// their current relative position after those.
function applyCardOrder() {
  const grid = document.getElementById('grid');
  const rank = id => { const i = cardPrefs.order.indexOf(id); return i < 0 ? Infinity : i; };
  gridCards()
    .map((el, pos) => ({ el, pos }))
    .sort((a, b) => (rank(a.el.id) - rank(b.el.id)) || (a.pos - b.pos))
    .forEach(({ el }) => grid.appendChild(el));
}

function applyCardVisibility() {
  allCards().forEach(card => {
    card.style.display = cardPrefs.hidden.includes(card.id) ? 'none' : '';
  });
  updateGroupWidths();
  renderHiddenCardsBar();
  sizeAllCards();
}

function renderHiddenCardsBar() {
  const bar = document.getElementById('hidden-cards-bar');
  if (!cardPrefs.hidden.length) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }
  bar.style.display = 'flex';
  bar.innerHTML = '<span>hidden:</span>' + cardPrefs.hidden.map(id => `
    <span class="hidden-card-chip">${cardLabel(id)}
      <button type="button" data-restore="${id}">show</button>
    </span>`).join('');
  bar.querySelectorAll('[data-restore]').forEach(btn => {
    btn.addEventListener('click', () => toggleCardHidden(btn.dataset.restore));
  });
}

function toggleCardHidden(id) {
  const idx = cardPrefs.hidden.indexOf(id);
  if (idx >= 0) cardPrefs.hidden.splice(idx, 1); else cardPrefs.hidden.push(id);
  saveCardPrefs();
  applyCardVisibility();
}

function buildCardControls(card) {
  if (card.querySelector(':scope > .card-controls')) return; // built once, reused

  const handle = document.createElement('div');
  handle.className = 'card-drag-handle';
  handle.textContent = '⠿';
  handle.title = 'Drag to move; drop on the middle of another card to combine them';
  // Native drag-and-drop drags the whole element it's set on; arming
  // `draggable` only while the handle is actively pressed keeps the rest
  // of the card (text, values) normally selectable the rest of the time.
  handle.addEventListener('mousedown', () => { card.draggable = true; });
  card.appendChild(handle);

  const ctrl = document.createElement('div');
  ctrl.className = 'card-controls';
  ctrl.innerHTML = `<button type="button" class="card-hide-btn" title="Hide this card">hide</button>`;
  ctrl.querySelector('button').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleCardHidden(card.id);
  });
  card.appendChild(ctrl);

  card.draggable = false;
  cardSizer?.observe(card);
}

// ── Packing the grid ──
// The grid's rows are only GRID_ROW_PX tall, and each card spans as many as
// its own height needs, so a tall card (Nodes) doesn't stretch the rest of
// its row: the cards beside it stack up in the space instead.
const GRID_ROW_PX = 4;
const GRID_GAP_PX = 16;   // the same as the grid's column gap

function sizeCard(card) {
  const inGrid = card.parentElement && card.parentElement.id === 'grid';
  const h = inGrid ? card.getBoundingClientRect().height : 0;
  card.style.gridRowEnd = h ? `span ${Math.ceil((h + GRID_GAP_PX) / GRID_ROW_PX)}` : '';
}
function sizeAllCards() { allCards().forEach(sizeCard); }

const cardSizer = typeof ResizeObserver === 'function'
  ? new ResizeObserver(entries => entries.forEach(e => sizeCard(e.target)))
  : null;

// ── Combined cards ──
// A combined card is a .card-group: a heading, then its displays (ordinary
// cards, shown without their own frame) in .group-members. Saved as
// { id, members: [card IDs] }.

function groupMembersEl(groupEl) { return groupEl.querySelector(':scope > .group-members'); }
function isGroup(el) { return el.classList.contains('card-group'); }

function createGroupEl(id) {
  const el = document.createElement('div');
  el.className = 'card card-group';
  el.id = id;
  el.innerHTML = '<div class="card-header group-header"></div><div class="group-members"></div>';
  buildCardControls(el);
  return el;
}

// The heading: the sensor's title once (or each title, for a mix), then a
// chip per display in its node's color. A chip is also that display's drag
// handle, for taking it back out.
function refreshGroup(groupEl) {
  const members = Array.from(groupMembersEl(groupEl).children);
  const kinds = [...new Set(members.map(m => cardKind(m.id)))];
  const same = kinds.length === 1 ? kinds[0] : null;
  [...groupEl.classList].filter(c => c.startsWith('kind-')).forEach(c => groupEl.classList.remove(c));
  groupEl.classList.toggle('same-kind', !!same);
  if (same) groupEl.classList.add(`kind-${same}`);

  const spec = same && kindSpec(same);
  const title = same ? spec.title : kinds.map(k => kindSpec(k)?.title || k).join(' · ');
  const chips = members.map(m => {
    const info = nodeInfo(cardNode(m.id));
    const what = same ? '' : ` · ${kindSpec(cardKind(m.id))?.title || ''}`;
    return `<span class="group-chip" draggable="true" data-member="${m.id}" style="--node-color:${info.color}"
                  title="Drag onto the edge of a card to give it its own card again">⠿ ${info.short}${what}</span>`;
  }).join('');
  groupEl.querySelector(':scope > .group-header').innerHTML = `
    <div class="card-heading">
      <span class="card-title">${title}</span>
      <div class="group-legend">${chips}</div>
    </div>
    ${spec && spec.label ? `<span class="node-badge">${spec.label}</span>` : ''}`;
}

// Put a newly created card into the combined card it was saved in, creating
// that where the card is now if it isn't on the page yet.
function placeInGroup(card, group) {
  let groupEl = document.getElementById(group.id);
  if (!groupEl) {
    groupEl = createGroupEl(group.id);
    card.parentNode.insertBefore(groupEl, card);
  }
  const box = groupMembersEl(groupEl);
  const rank = id => group.members.indexOf(id);
  const next = Array.from(box.children).find(c => rank(c.id) > rank(card.id));
  box.insertBefore(card, next || null);
  refreshGroup(groupEl);
}

// A combined card is one column wide, like any card, unless what's in it
// really needs two: more than six soil gauges, or a display that would be
// wide on its own card (e.g. two power monitors) in a mixed one.
function updateGroupWidths() {
  document.querySelectorAll('#grid > .card-group').forEach(g => {
    const shown = Array.from(groupMembersEl(g).children).filter(c => c.style.display !== 'none');
    const wide = g.classList.contains('kind-soil')
      ? g.querySelectorAll('.soil-card').length > 6
      : shown.some(c => c.classList.contains('card-wide'));
    g.classList.toggle('card-wide', wide);
  });
}

function combineCards(src, target) {
  const onPage = new Set(allCards().map(c => c.id));
  let groupEl = target;
  if (!isGroup(target)) {
    groupEl = createGroupEl(`card-group-${Date.now().toString(36)}`);
    target.parentNode.insertBefore(groupEl, target);
    groupMembersEl(groupEl).appendChild(target);
  }
  const moving = isGroup(src) ? Array.from(groupMembersEl(src).children) : [src];
  moving.forEach(m => groupMembersEl(groupEl).appendChild(m));
  if (isGroup(src)) {
    // Displays saved in src that aren't on the page right now go along too.
    const saved = cardPrefs.groups.find(g => g.id === src.id);
    const absent = saved ? saved.members.filter(id => !onPage.has(id)) : [];
    if (absent.length) {
      let entry = cardPrefs.groups.find(g => g.id === groupEl.id);
      if (!entry) cardPrefs.groups.push(entry = { id: groupEl.id, members: [] });
      entry.members.push(...absent);
    }
    src.remove();
  }
  refreshGroup(groupEl);
}

// After a drag: rebuild the saved combined cards from the page, dissolve any
// left with fewer than two displays, and keep saved ones that have nothing
// on the page right now.
function tidyGroups() {
  const onPage = new Set(allCards().map(c => c.id));
  const groups = [];
  document.querySelectorAll('#grid > .card-group').forEach(gEl => {
    const present = Array.from(groupMembersEl(gEl).children).map(c => c.id);
    const saved = cardPrefs.groups.find(g => g.id === gEl.id);
    const absent = saved ? saved.members.filter(id => !onPage.has(id)) : [];
    if (present.length + absent.length < 2) {
      present.forEach(id => gEl.parentNode.insertBefore(document.getElementById(id), gEl));
      cardPrefs.hidden = cardPrefs.hidden.filter(h => h !== gEl.id);
      gEl.remove();
      return;
    }
    refreshGroup(gEl);
    groups.push({ id: gEl.id, members: present.concat(absent) });
  });
  for (const g of cardPrefs.groups) {
    if (!document.getElementById(g.id) && g.members.every(id => !onPage.has(id))) groups.push(g);
  }
  cardPrefs.groups = groups;
}

// A newly created sensor card goes at the end of the grid by default (or
// into its saved combined card), then picks up its saved position and
// hidden state, if any.
function addCardToLayout(card) {
  const grid = document.getElementById('grid');
  grid.appendChild(card);
  buildCardControls(card);
  const group = cardPrefs.groups.find(g => g.members.includes(card.id));
  if (group) placeInGroup(card, group);
  applyCardOrder();
  applyCardVisibility();
}

// Two ways to drag, with the same rules: the mouse uses native HTML5
// drag-and-drop (armed per-drag by the handle's mousedown above, or a
// combined card's chips); a finger or pen uses pointer events from the same
// handle or chips (initTouchDrag), since phones don't do native drag-and-drop.
// Nothing moves during the drag: dropTarget/dropAction say what letting go
// would do, shown by a class on the target card.
let dragSrcId = null;
let dropTarget = null;
let dropAction = null;   // 'before', 'after' or 'combine'

// Is the grid down to one column (a phone)? Then a card moves above or below
// another, rather than to its left or right.
function gridIsOneColumn() {
  const grid = document.getElementById('grid');
  return getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length === 1;
}

// What letting go of dragEl at (x, y) over the card `over` would do: its
// middle combines the two, its edges (left/right, or top/bottom in one
// column) put dragEl beside it.
function aimDrop(over, dragEl, x, y) {
  if (!dragEl || !over || over === dragEl) { setDrop(null, null); return; }
  const column = gridIsOneColumn();
  document.getElementById('grid').classList.toggle('one-column', column);
  const rect = over.getBoundingClientRect();
  const fx = (x - rect.left) / rect.width;
  const fy = (y - rect.top) / rect.height;
  const middle = column ? fy > 0.3 && fy < 0.7 : fx > 0.25 && fx < 0.75 && fy > 0.15 && fy < 0.85;
  // Over its own combined card, a display can only be taken out (to
  // either side), not combined back in.
  if (middle && !over.contains(dragEl)) setDrop(over, 'combine');
  else if (middle) setDrop(null, null);
  else setDrop(over, (column ? fy : fx) < 0.5 ? 'before' : 'after');
}

function dropDragged() {
  const grid = document.getElementById('grid');
  const dragEl = dragSrcId && document.getElementById(dragSrcId);
  if (!dragEl || !dropTarget) return;
  if (dropAction === 'combine') combineCards(dragEl, dropTarget);
  else grid.insertBefore(dragEl, dropAction === 'before' ? dropTarget : dropTarget.nextSibling);
}

// After any drag: tidy up, and save the layout if something was dragged.
function endDrag() {
  const grid = document.getElementById('grid');
  grid.querySelectorAll('.dragging').forEach(el => el.classList.remove('dragging'));
  allCards().forEach(card => { card.draggable = false; });
  setDrop(null, null);
  if (dragSrcId) {
    tidyGroups();
    // Keep saved positions of cards that aren't on the page right now,
    // after the ones that are.
    const onPage = gridCards().map(el => el.id);
    cardPrefs.order = onPage.concat(cardPrefs.order.filter(id => !onPage.includes(id)));
    saveCardPrefs();
    applyCardVisibility();
  }
  dragSrcId = null;
}

// Dragging with a finger: press the ⠿ handle (or a combined card's chip)
// and move. A label with the card's name follows the finger, the page
// scrolls when it nears the top or bottom of the screen, and letting go
// drops the card as the mouse would.
const TOUCH_SCROLL_EDGE_PX = 70;   // this close to the top or bottom: scroll
const TOUCH_SCROLL_MAX_PX  = 14;   // per frame, at the very edge
let touchDrag = null;              // {pointerId, ghost, x, y}

function aimTouchDrag() {
  const { ghost, x, y } = touchDrag;
  // Centred above the finger, kept on the screen
  const left = Math.max(8, Math.min(x - ghost.offsetWidth / 2, innerWidth - ghost.offsetWidth - 8));
  ghost.style.transform = `translate(${left}px, ${y}px)`;
  const under = document.elementFromPoint(x, y);
  aimDrop(under && under.closest('#grid > .card'), document.getElementById(dragSrcId), x, y);
}

function touchDragScroll() {
  if (!touchDrag) return;
  const { y } = touchDrag;
  const edge = y < TOUCH_SCROLL_EDGE_PX ? y - TOUCH_SCROLL_EDGE_PX
             : y > innerHeight - TOUCH_SCROLL_EDGE_PX ? y - (innerHeight - TOUCH_SCROLL_EDGE_PX) : 0;
  if (edge) {
    window.scrollBy(0, Math.round(TOUCH_SCROLL_MAX_PX * Math.max(-1, Math.min(1, edge / TOUCH_SCROLL_EDGE_PX))));
    aimTouchDrag();   // the page moved under the finger
  }
  requestAnimationFrame(touchDragScroll);
}

function stopTouchDrag(drop) {
  if (!touchDrag) return;
  touchDrag.ghost.remove();
  touchDrag = null;
  if (drop) dropDragged();
  endDrag();
}

// Started on the grid; followed on the whole page, so a finger that strays
// outside the grid (onto the header, say) is still tracked.
function initTouchDrag(grid) {
  grid.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || touchDrag) return;   // the mouse uses native drag-and-drop
    const chip = e.target.closest('.group-chip');
    const handle = !chip && e.target.closest('.card-drag-handle');
    const card = chip ? document.getElementById(chip.dataset.member) : handle && handle.closest('.card');
    if (!card) return;
    e.preventDefault();
    try { (chip || handle).setPointerCapture(e.pointerId); } catch (err) { /* moves still reach the grid */ }
    dragSrcId = card.id;
    (chip || card).classList.add('dragging');
    const ghost = document.createElement('div');
    ghost.className = 'touch-drag-ghost';
    ghost.textContent = `⠿ ${cardLabel(card.id)}`;
    document.body.appendChild(ghost);
    touchDrag = { pointerId: e.pointerId, ghost, x: e.clientX, y: e.clientY };
    aimTouchDrag();
    requestAnimationFrame(touchDragScroll);
  });
  document.addEventListener('pointermove', (e) => {
    if (!touchDrag || e.pointerId !== touchDrag.pointerId) return;
    touchDrag.x = e.clientX;
    touchDrag.y = e.clientY;
    aimTouchDrag();
  });
  document.addEventListener('pointerup', (e) => {
    if (touchDrag && e.pointerId === touchDrag.pointerId) stopTouchDrag(true);
  });
  document.addEventListener('pointercancel', (e) => {
    if (touchDrag && e.pointerId === touchDrag.pointerId) stopTouchDrag(false);
  });
}

function setDrop(target, action) {
  if (dropTarget === target && dropAction === action) return;
  if (dropTarget) dropTarget.classList.remove('drop-before', 'drop-after', 'merge-target');
  dropTarget = target;
  dropAction = action;
  if (target) target.classList.add(action === 'combine' ? 'merge-target' : `drop-${action}`);
}

function initCardDragAndDrop() {
  const grid = document.getElementById('grid');

  grid.addEventListener('dragstart', (e) => {
    // A finger drag is under way: a press-and-hold native drag (Android
    // Chrome does those on draggable chips) mustn't take over from it.
    if (touchDrag) { e.preventDefault(); return; }
    const chip = e.target.closest && e.target.closest('.group-chip');
    const card = chip ? document.getElementById(chip.dataset.member) : e.target.closest('.card');
    if (!card || (!chip && !card.draggable)) return;
    e.stopPropagation();
    dragSrcId = card.id;
    (chip || card).classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', card.id);   // Firefox won't start a drag without data
  });

  grid.addEventListener('dragover', (e) => {
    if (!dragSrcId || touchDrag) return;
    e.preventDefault();
    aimDrop(e.target.closest('#grid > .card'), document.getElementById(dragSrcId), e.clientX, e.clientY);
  });

  grid.addEventListener('dragleave', (e) => {
    if (dropTarget && !grid.contains(e.relatedTarget)) setDrop(null, null);
  });

  grid.addEventListener('drop', (e) => {
    if (!dragSrcId || touchDrag) return;
    e.preventDefault();
    dropDragged();
  });

  grid.addEventListener('dragend', () => {
    if (!touchDrag) endDrag();
  });

  initTouchDrag(grid);

  // If the mouse is pressed on a handle and released without a drag ever
  // starting (a click, essentially), un-arm draggable so it doesn't linger.
  document.addEventListener('mouseup', () => {
    if (dragSrcId) return; // an actual drag is in progress; dragend will handle it
    allCards().forEach(card => { card.draggable = false; });
  });

  window.addEventListener('resize', sizeAllCards);
}

function initCardCustomization() {
  gridCards().forEach(buildCardControls);
  applyCardOrder();
  applyCardVisibility();
  initCardDragAndDrop();
}

// How the Pi reaches a node, for its row: "over Wi-Fi", or for a node with
// both links, the one in use now and the backup ("over the radio (Wi-Fi
// backup)"). Refresh and the ping test go over the one in use.
function linkLabel(info) {
  // (a node set to send MessagePack over the radio says so: nodes.json radio_format)
  const name = link => link === 'wifi' ? 'Wi-Fi'
    : `the radio${info.radio_format === 'msgpack' ? ' (MessagePack)' : ''}`;
  const backup = (info.links || []).filter(l => l !== info.link);
  return `over ${name(info.link)}${backup.length ? ` (${backup.map(name).join(', ')} backup)` : ''}`;
}

import { sanitizeParams } from './game/validation.js';
import { urlSetting, shareUrl, followInUrl, copyText } from './game/sharelink.js';
import { Simulation } from './sim/clock.js';
import { carbonBudget, FOSSIL_TOTAL } from './physics/volatiles.js';
import { EARTH, PRESETS } from './game/presets.js';
import { SCENARIOS } from './game/scenarios.js';
import { SLOTS, buildSaveFile, parseSaveFile, planImport } from './game/saves.js';
import { key as storeKey, storageScope } from './game/storage.js';
import { RESTORE_CAP, pushRestore, findRestore, truncateAfter } from './game/timeline.js';
import { captureWorld, applyWorld } from './game/snapshot.js';
import { classify, reasonText, STATES } from './physics/classify.js';
import { derive } from './physics/planet.js';
import { runawayLimit } from './physics/radiation.js';
import { eukaryoteOxygen, EARTH_BIOMASS_GTC } from './physics/biology.js';
import { NBANDS, lockFactor } from './physics/climate.js';
import { clamp } from './physics/constants.js';
import { PlanetView, MIN_ZOOM, MAX_ZOOM, BODY_MAPS } from './render/planet.js';
import { SoftwareView } from './render/software.js';
import { drawHistory, drawProfile, drawWater, drawPhase, historyTimeAtX,
         profileBandAtX } from './render/charts.js';
import { loadDiscovered, saveDiscovered, buildLogUI, markFound } from './game/log.js';
import { SLIDERS, INTERIOR_BODIES, parseValue, toSlider, fromSlider, snapToDisplay } from './game/controls.js';

const $ = (s) => document.querySelector(s);

// ---------------------------------------------------------------------------
// Slider definitions
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
// The `earth` preset, not the bare EARTH constant. They differ in one field:
// the preset has us on it. Booting from the constant meant a fresh load gave a
// planet that looked exactly like the Earth chip and quietly behaved like a
// pre-industrial one -- 427 ppm sitting still instead of climbing. The warming
// is real; hiding it in the default is worse than showing it.
const params = { ...PRESETS.earth.params, ...paramsFromHash() };
const sim = new Simulation(params);
// A do-nothing renderer until start() picks a real one. Creating a WebGL context
// here only to throw it away wasted one of the handful a browser will grant, and
// the frame loop is running before start() finishes either way.
function nullView() {
  return {
    failed: false, ready: false, software: false, api: null, quality: 'high',
    wantTextures: false, texturesLoaded: false,
    yaw: 0, pitch: 0, spin: 0, spinVel: 0, spinPaused: false,
    async init() { return false; }, async loadTextures() { return false; },
    render() {}, setQuality() {}, refreshAfterResume() {}, forgetGpuState() {},
    async restore() {},
  };
}
let view = nullView();
const renderState = { time: 0, seed: Math.random() * 100 };
const discovered = loadDiscovered();

// Surface style. Generated albedo maps are the default; ?graphics=procedural
// (or ?graphics=proc) selects the fully procedural look instead, and the button
// in the view controls switches between them at any time.
// Rendering detail. High everywhere by default; Low is a manual choice for
// hardware that still struggles, and it is remembered between visits.
const QUALITY_KEY = storeKey('quality.v1');
const ATMO_KEY = storeKey('atmosphere.v1');

// Stylised by default. A real atmosphere is a hairline -- Earth's is 0.7% of its
// radius -- and the whole point of the app is watching one change, so the
// exaggerated shell is a deliberate and useful diagram. The realistic mode is
// there for when you want to know what it would actually look like: a thin
// bright rim, and no seeing the ground through ninety bar of gas.
function atmosphereFromUrl() {
  const a = (new URLSearchParams(location.search).get('atmosphere') || '').toLowerCase();
  if (a === 'real' || a === 'realistic') return true;
  if (a === 'stylised' || a === 'stylized') return false;
  try { return localStorage.getItem(ATMO_KEY) === 'realistic'; } catch { return false; }
}

// Whether Reset leaves the clock stopped. On by default: a reset is usually the
// start of setting something up, and at a year a second the first decades of a
// world you have not finished building are wasted ones. Remembered, because it
// is a working habit rather than a property of any particular planet.
const RESET_PAUSED_KEY = storeKey('resetPaused.v1');
function resetPausedPref() {
  try { return localStorage.getItem(RESET_PAUSED_KEY) !== 'run'; } catch { return true; }
}
let resetPaused = resetPausedPref();

function updateAtmoButton() {
  const b = $('#btn-atmo');
  if (!b) return;
  const real = !!view.realistic;
  b.setAttribute('aria-pressed', String(real));
  b.textContent = real ? '◉' : '◍';
  b.title = real
    ? 'Atmosphere: realistic — true scale height, and an opaque one hides the ground'
    : 'Atmosphere: stylised — the shell is exaggerated so you can see it change';
}
function qualityFromUrl() {
  const q = (new URLSearchParams(location.search).get('quality') || '').toLowerCase();
  if (q === 'low') return 'low';
  if (q === 'high') return 'high';
  try { const v = localStorage.getItem(QUALITY_KEY); if (v === 'low' || v === 'high') return v; } catch { }
  return 'high';
}

// Which renderer to use. Software is chosen automatically when WebGL2 is
// missing, and can be chosen deliberately from the button or ?renderer=software
// — useful for seeing what someone else is getting.
// Why each renderer was rejected during start-up.
const rendererLog = [];

// Deliberately NOT remembered between visits. Forcing a lesser renderer is a
// diagnostic — for looking at what someone else's machine gets — and making it
// stick meant one curious click left the planet drawn on the CPU for good, hard
// refresh included. The URL parameter covers the case where someone really does
// want it every time.
// Whether the renderer in use was picked on purpose -- by the URL or the
// button -- rather than fallen back to. Only a picked one goes into a shared
// link: a sender whose GPU failed should not put the recipient on the CPU.
let rendererChosen = !!urlSetting('renderer');
function rendererFromUrl() {
  const r = (new URLSearchParams(location.search).get('renderer') || '').toLowerCase();
  if (r === 'software' || r === 'sw' || r === 'cpu') return 'software';
  if (r === 'webgl1' || r === 'gl1') return 'gl1';
  return 'gl2';
}

function updateRendererButton() {
  const b = $('#btn-renderer');
  if (!b) return;
  const sw = !!view.software;
  const api = sw ? 'CPU' : (view.api === 'WebGL1' ? 'GL1' : 'GL2');
  b.textContent = api;
  b.dataset.kind = sw ? 'software' : 'gpu';
  b.title = sw
    ? 'Drawn on the CPU — no WebGL needed. Click to try the GPU.'
    : `Drawn on the GPU via ${view.api}. Click to switch to software rendering.`;
}

// Swap renderer. A canvas keeps its context type for life, so the element
// itself has to be replaced rather than re-used.
async function useRenderer(kind) {
  const old = view;
  // Hand the old context back before taking another: a browser grants only a
  // handful, and cycling renderers would otherwise exhaust them.
  try { old.gl?.getExtension('WEBGL_lose_context')?.loseContext(); } catch { }
  const canvas = $('#planet');
  const fresh = canvas.cloneNode(false);
  canvas.replaceWith(fresh);
  view = kind === 'software' ? new SoftwareView(fresh)
       : new PlanetView(fresh, kind === 'gl1' ? 'webgl1' : 'webgl2');
  // carry the viewpoint across so the swap is not disorienting
  view.yaw = old.yaw ?? 0; view.pitch = old.pitch ?? 0;
  view.spin = old.spin ?? 0; view.spinPaused = old.spinPaused ?? false;
  view.spinVel = old.spinVel ?? 0;
  view.zoom = old.zoom ?? 1;
  if (activeBody) view.setBody?.(activeBody);
  window.__app.view = view;
  const ok = await view.init();
  bindPlanetDrag();
  document.body.classList.toggle('software-render', !!view.software);
  if (ok && !view.software) {
    view.setQuality(qualityFromUrl());
    view.wantTextures = graphicsFromUrl();
    await view.loadTextures();
    updateGfxButton();
    $('#btn-gfx').disabled = !view.texturesLoaded;
  } else if (view.software) {
    view.setQuality(qualityFromUrl());
    $('#btn-gfx').disabled = true;
    $('#btn-gfx').title = 'Surface maps need WebGL2';
  }
  view.realistic = atmosphereFromUrl();
  updateRendererButton();
  updateQualityButton();
  updateAtmoButton();
  // From here on the view is live, so a later collapse — a driver that gives up
  // mid-session — has somewhere to report to. During start-up the loop below
  // handles failure itself, which is why this is wired only after init().
  view.onFatal = (why) => { recoverRenderer(why); };
  return ok;
}

// ---------------------------------------------------------------------------
// Recovery. A WebGL context can be taken away at any moment — switching apps on
// a tablet is the usual way — and the browser is supposed to hand it back. When
// it does not, the canvas is simply black for the rest of the visit, which is
// what people were seeing. A canvas cannot be given a second context, so the
// only way back is to build a fresh one; failing that, drop to the CPU.
// ---------------------------------------------------------------------------
let recovering = false, recoveries = 0, healthySince = null;
async function recoverRenderer(why) {
  if (recovering) return;
  recovering = true;
  try {
    const wasSoftware = !!view.software;
    const kind = wasSoftware ? 'software' : (view.api === 'WebGL1' ? 'gl1' : 'gl2');
    // Rebuild the same renderer twice; if the GPU keeps dropping out, stop
    // fighting it and use the path that cannot be taken away.
    const next = (!wasSoftware && recoveries < 2) ? kind : 'software';
    recoveries++;
    console.warn(`renderer recovery after ${why} → ${next}`);
    let ok = await useRenderer(next);
    if ((!ok || view.failed) && next !== 'software') ok = await useRenderer('software');
    if (view.software) {
      toast('The GPU dropped out — drawing on the CPU instead. The simulation is unaffected.', 7000);
    }
  } finally {
    recovering = false;
  }
}

// The context has been gone this long, with the page in front of the user, before
// we stop waiting for the browser to make good on restoring it.
const LOST_GRACE_MS = 4000;

// A GPU that has behaved for this long is not the flaky GPU the recovery
// counter is meant to give up on.
const HEALTHY_RESET_MS = 60000;

function checkRendererHealth() {
  if (recovering || view.software || view.failed) return;
  if (document.visibilityState !== 'visible') return;
  const lost = view.contextLost || (view.gl && view.gl.isContextLost());
  if (!lost) {
    view.lostSince = null;
    // `recoveries` used to count every loss for the whole visit, so the third
    // app switch of a session dropped to the CPU and stayed there no matter how
    // healthy the GPU was in between. Losing the context on suspend is normal
    // mobile behaviour, not evidence of a bad driver: once a rebuild has held
    // for a minute, forget it happened.
    healthySince = healthySince ?? performance.now();
    if (recoveries > 0 && performance.now() - healthySince > HEALTHY_RESET_MS) {
      recoveries = 0;
      console.warn('renderer healthy again; recovery counter reset');
    }
    return;
  }
  healthySince = null;
  if (view.lostSince == null) { view.lostSince = performance.now(); return; }
  if (performance.now() - view.lostSince > LOST_GRACE_MS) recoverRenderer('the context was never restored');
}

// The settings a shared link carries, as the query values their readers take.
// Every one is written out, defaults included, so the recipient sees what the
// sender sees rather than whatever their own browser remembered.
function currentSettings() {
  const renderer = view.software ? 'software' : (view.api === 'WebGL1' ? 'gl1' : 'gl2');
  return {
    graphics: (view.software ? graphicsFromUrl() : view.wantTextures) ? 'textured' : 'procedural',
    quality: view.quality === 'low' ? 'low' : 'high',
    atmosphere: view.realistic ? 'realistic' : 'stylised',
    renderer: rendererChosen && renderer !== 'gl2' ? renderer : null,
  };
}

function graphicsFromUrl() {
  const q = (new URLSearchParams(location.search).get('graphics') || '').toLowerCase();
  if (q === 'procedural' || q === 'proc') return false;
  if (q === 'textured' || q === 'tex') return true;
  return true;   // default
}
let activeScenario = null, scenarioResult = null, settling = false, activePreset = 'earth';

// ---- the two star modes ---------------------------------------------------
// Both are functions of *simulated* time and nothing else, which is the whole
// point of them: the answer must not depend on the frame rate, on the clock
// speed, or on how fast a mouse moved. `slew` and `starAge` therefore record a
// starting point and a starting year, and every readout recomputes the value
// from w.time rather than accumulating an increment.
//
// EASE_PER_YEAR is a hundredth of an S(+) every twenty megayears, and it is slow
// enough that the answer stops being about the ramp. Eased at this rate Earth
// tips at 1.259 S(+) starting from today, at 1.259 starting pre-industrial, and
// at 1.259 starting from the +2.2 Gyr preset already at 1.20 -- three different
// atmospheres, three different temperatures, one edge, matching calibrate.mjs'
// quasi-static sweep to a thousandth. Move any faster and that stops being true:
// in a single jump the same planet tips at 1.21, and stepped up at 20 kyr a step
// it appears to hold to 1.32 while actually being gone in under three megayears.
const EASE_PER_YEAR = 0.01 / 2e7;
// Ten per cent a gigayear, compounding, and flat. That is the number a
// main-sequence star is worth near today and it is what this mode was asked
// for; the alternative was driving Gough (1981) forwards from an age inferred
// by inverting it, which is how this mode came to dim GJ 1132 b from 18.8 S(+)
// to 0.05 and report "-65.6% per Gyr". The relation has a pole at 16 Gyr and
// goes *negative* past it, and inverting an insolation to an age only ever made
// sense for a planet at one au of a Sun-like star anyway. A constant rate has
// no domain to leave.
const BRIGHTEN_PER_GYR = 0.10;
// The slider's own range, so the star can never be driven off the end of the
// control that is supposed to be showing it.
const STAR_DEF = SLIDERS.find((d) => d.key === 'insolation');
const SLIDER_MIN = STAR_DEF.min, SLIDER_MAX = STAR_DEF.max;
let easeStar = false, mainSeqStar = false;
let slew = null;      // { from, to, startYear } while a change is being spread
let starAge = null;   // { baseS, startYear } while the star is brightening
// The last value a person actually asked for, and the moment the star started
// moving on its own from it. Both modes now write the slider as the star moves,
// so without this the number you typed would be gone the instant it did.
let starManual = null;   // { S, atYear }

function starStatus(text) {
  const el = $('#star-status');
  if (el) el.textContent = text || '';
}

// Where the star stands at the world's own time, or null when no mode is on.
// Pure: it reads w.time and returns the value that time implies.
function starValueAt(w) {
  if (mainSeqStar && starAge) {
    const gyr = (w.time - starAge.startYear) / 1e9;
    // Clamped to the slider's range *or wherever the star already was*,
    // whichever is wider. Switching a mode on must never move the planet, and a
    // world can legitimately sit outside the control: Titan receives 0.011 S(+)
    // against a 0.005 floor now, but it was 0.05 and turning the star on threw
    // Titan four and a half times brighter before it had ticked once.
    const lo = Math.min(SLIDER_MIN, starAge.baseS), hi = Math.max(SLIDER_MAX, starAge.baseS);
    return clamp(starAge.baseS * Math.pow(1 + BRIGHTEN_PER_GYR, gyr), lo, hi);
  }
  if (!slew) return null;
  const span = Math.abs(slew.to - slew.from);
  const need = span / EASE_PER_YEAR;
  const f = need > 0 ? clamp((w.time - slew.startYear) / need, 0, 1) : 1;
  return slew.from + (slew.to - slew.from) * f;
}

// Everything that moves a control off simulated time, run by the clock once
// per step -- see Simulation.stepOnce() for why. The star used to be driven
// from the readout, ten times a REAL second, which at the top of the rate
// slider is once every thirty megayears of simulated time: a brightening Sun
// was a staircase, and a step-size-dependent one, because each riser landed
// wherever the frame happened to end.
function stepDrive(w) {
  scenarioDrive(w);
  const v = starValueAt(w);
  if (v != null && Math.abs((w.params.insolation ?? 0) - v) > 1e-9) w.params.insolation = v;
}
sim.drive = stepDrive;

// Show whichever mode is on. Called from updateReadout, ten times a second,
// and idempotent: the world's value is already set by stepDrive; this puts it
// on the slider and writes the status line.
function driveStar(w) {
  const v = starValueAt(w);
  if (mainSeqStar && starAge) {
    setStarValue(v);
    starStatus(`brightening ${(BRIGHTEN_PER_GYR * 100).toFixed(0)}% per Gyr` + sinceManual(w, v));
    return;
  }
  if (!slew) { starStatus(''); return; }
  const span = Math.abs(slew.to - slew.from);
  const need = span / EASE_PER_YEAR;
  const f = need > 0 ? clamp((w.time - slew.startYear) / need, 0, 1) : 1;
  setStarValue(v);
  if (f >= 1) { slew = null; starStatus(''); return; }
  starStatus(`easing to ${slew.to.toFixed(3)} S⊕ — ${fmtTime(need * (1 - f))} to go`
           + sinceManual(w));
}

// A new world means a new clock, and both modes are anchored to w.time. A
// preset, a scenario, a save or the reset button puts that clock back to zero
// underneath them, and a startYear left over from the previous world would then
// read as hundreds of megayears of brightening that never happened -- or, worse,
// as negative time, which sends the star backwards. So re-anchor: the mode
// stays on, an ease in flight is abandoned, and the Sun adopts the new world's
// insolation and works out its age from that.
//
// Deliberately not called on a history scrub. That is the same world going back
// into its own past, and there the anchoring is exactly right: the star is a
// function of w.time, so rewinding the planet rewinds the star with it.
function rebaseStar() {
  slew = null;
  const S = sim.world.params.insolation ?? params.insolation;
  starAge = mainSeqStar ? { baseS: S, startYear: sim.world.time } : null;
  starManual = mainSeqStar ? { S, atYear: sim.world.time } : null;
  starStatus('');
}

// The world's insolation, and the control with it.
//
// This used to leave the slider alone on the theory that it should hold what you
// asked for while the readout below said where the star had actually got to.
// That is not what it looks like from the outside: a mode whose whole job is to
// move the star left the one number naming the star sitting still, so the star
// appeared not to be running at all. The control follows now, exactly as the
// five reservoir sliders do, and the value you set is kept in the status line
// underneath instead of in the slider -- which is where it can also say how long
// the star has been moving since.
//
// Skipped while that control is being typed into or dragged, for the same reason
// syncLiveControls skips: nothing should rewrite a field under someone's cursor.
function setStarValue(v) {
  // Normally already there, set by stepDrive on the last step; a paused world
  // takes no steps, and then this is what moves it.
  if (Math.abs((sim.world.params.insolation ?? 0) - v) > 1e-9) sim.setParams({ insolation: v });
  const e = els.insolation;
  if (!e || e.editing || e.dragging) return;
  params.insolation = v;
  const pos = clamp(toSlider(e.def, v), 0, 1000);
  e.input.value = String(pos);
  e.input.style.setProperty('--fill', `${pos / 10}%`);
  e.out.value = e.def.fmt(v);
}

// "…and it has been doing that for a while, having started from here."
//
// Everything the status line says is relative, deliberately. It used to open
// with the star's absolute age -- "Sun at 7.85 Gyr" -- which is a claim this
// model has no business making: the age is inferred by inverting Gough for a
// planet at one au of a Sun-like star, and Venus and Mars are neither. Nothing
// here simulates a red giant either, so an absolute age on the main sequence is
// a number with nowhere to go. The *rate* still comes from that inference,
// because the rate is what steepens; it simply is not presented as a fact about
// the star.
function sinceManual(w, now = null) {
  if (!starManual) return '';
  const dt = w.time - starManual.atYear;
  if (!(dt > 0)) return '';
  const pct = now && starManual.S > 0
    ? `, ${now >= starManual.S ? '+' : ''}${((now / starManual.S - 1) * 100).toFixed(1)}%` : '';
  return ` · ${fmtTime(dt)}${pct} since you set ${starManual.S.toFixed(3)} S⊕`;
}

// The world as it was handed to you. Reset restores exactly this, because the
// composition controls drift on their own as the simulation runs them and
// "reset" that kept the drifted values would not put anything back.
//
// Read off the *world's* parameters rather than the live `params` object the
// sliders share. The two agree everywhere except in the one place that matters
// here: `params` follows the reservoirs as they drift, because the five live
// controls are outputs as well as inputs, while `sim.world.params` only moves
// when something is actually set. Saving a world at four hundred megayears and
// resetting has to land in the same place as loading that save and resetting,
// and it is the second of those that decides which -- a save carries
// `sim.world.params` and nothing else.
let initialParams = { ...sim.world.params };
let initialSeed = renderState.seed;
function rememberStart() {
  initialParams = { ...sim.world.params };
  initialSeed = renderState.seed;
}

const els = {};
function buildSliders() {
  for (const d of SLIDERS) {
    const host = $(`#sliders-${d.g}`);
    const wrap = document.createElement('div');
    wrap.className = 'ctl' + (d.live ? ' live' : '');
    wrap.innerHTML = `
      <div class="ctl-top">
        <label for="s-${d.key}"${d.live ? ' title="The simulation moves this one on its own"' : ''}>${d.label}</label>
        <input class="val" id="o-${d.key}" type="text" inputmode="decimal" spellcheck="false"
               aria-label="${d.label} value, type to set exactly">
      </div>
      <input id="s-${d.key}" type="range" min="0" max="1000" step="1"
             aria-label="${d.label}">
      ${d.note ? `<div class="ctl-note">${d.note}</div>` : ''}
      ${d.extra || ''}`;
    host.appendChild(wrap);
    const input = wrap.querySelector('input[type=range]'), out = wrap.querySelector('input.val');
    els[d.key] = { input, out, def: d, editing: false, dragging: false };

    // Real interiors, as one-click pairs. These set the heat *and* the
    // volcanism, because on an actual body the two are not independent -- see
    // INTERIOR_BODIES for where each number comes from and what `total` means.
    if (d.bodies) {
      const row = document.createElement('div');
      row.className = 'chip-row body-heat';
      for (const b of INTERIOR_BODIES) {
        const c = document.createElement('button');
        c.className = 'chip'; c.dataset.body = b.id;
        c.textContent = b.name;
        const heat = b.heat < 1 ? `${(b.heat * 1e3).toFixed(0)} mW/m²` : `${b.heat} W/m²`;
        const volc = b.total === 0 ? 'no carbon outgassing'
          : `${b.total < 1 ? b.total : b.total.toFixed(b.total < 10 ? 1 : 0)}× Earth’s outgassing`;
        c.title = `${heat} · ${volc}\n${b.note}`;
        c.addEventListener('click', () => {
          params.internalHeat = b.heat;
          params.outgassing = b.outgassing;
          syncSliders();
          applyParams('internalHeat');
          applyParams('outgassing');
          markBody();
          toast(`${b.name} — ${heat}, ${volc}`);
        });
        row.appendChild(c);
      }
      wrap.appendChild(row);
      els._bodyRow = row;
    }

    input.addEventListener('input', () => {
      const v = snapToDisplay(d, fromSlider(d, +input.value));
      params[d.key] = v;
      if (!els[d.key].editing) out.value = d.fmt(v);
      input.style.setProperty('--fill', `${input.value / 10}%`);
      applyParams(d.key);
    });
    input.addEventListener('pointerdown', () => { els[d.key].dragging = true; });
    addEventListener('pointerup', () => { els[d.key].dragging = false; });

    // typing an exact value
    out.addEventListener('focus', () => { els[d.key].editing = true; out.select(); });
    out.addEventListener('blur', () => { els[d.key].editing = false; commitTyped(d); });
    out.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); out.blur(); }
      if (e.key === 'Escape') { els[d.key].editing = false; out.value = d.fmt(params[d.key]); out.blur(); }
    });
  }

  // tidal locking toggle
  const host = $('#sliders-star');
  const t = document.createElement('div');
  t.className = 'toggle';
  t.innerHTML = `<label for="lock">Tidally locked</label>
    <button id="lock" class="switch" role="switch" aria-pressed="false"></button>`;
  host.appendChild(t);
  const btn = t.querySelector('#lock');
  btn.addEventListener('click', () => {
    params.tidallyLocked = !params.tidallyLocked;
    btn.setAttribute('aria-pressed', String(params.tidallyLocked));
    applyParams('tidallyLocked');
  });
  els._lock = btn;
}

function commitTyped(d) {
  const e = els[d.key];
  const v = parseValue(d, e.out.value, params[d.key]);
  if (v === null || !isFinite(v)) { e.out.value = d.fmt(params[d.key]); e.out.classList.remove('bad'); return; }
  const clamped = clamp(v, d.zero ? 0 : d.min, d.max);
  params[d.key] = clamped;
  const sPos = clamp(toSlider(d, clamped), 0, 1000);
  e.input.value = String(sPos);
  e.input.style.setProperty('--fill', `${sPos / 10}%`);
  e.out.value = d.fmt(clamped);
  if (Math.abs(clamped - v) > Math.abs(v) * 1e-6) {
    e.out.classList.add('bad');
    setTimeout(() => e.out.classList.remove('bad'), 900);
    toast(`${d.label} limited to ${d.fmt(clamped)}`);
  }
  applyParams(d.key);
}

// Which interior preset, if any, the two controls are currently sitting on.
// Both have to match: half of a pair is not that body.
function markBody() {
  if (!els._bodyRow) return;
  const near = (a, b) => Math.abs(a - b) <= Math.abs(b) * 1e-6 + 1e-12;
  for (const c of els._bodyRow.children) {
    const b = INTERIOR_BODIES.find((x) => x.id === c.dataset.body);
    c.classList.toggle('active',
      !!b && near(params.internalHeat ?? 0, b.heat) && near(params.outgassing ?? 0, b.outgassing));
  }
}

function syncSliders() {
  for (const d of SLIDERS) {
    const e = els[d.key];
    const s = clamp(toSlider(d, params[d.key]), 0, 1000);
    e.input.value = String(s);
    e.input.style.setProperty('--fill', `${s / 10}%`);
    e.out.value = d.fmt(params[d.key]);
  }
  els._lock.setAttribute('aria-pressed', String(!!params.tidallyLocked));
  markBody();
}

// Reading the live value of a control the simulation evolves on its own.
const LIVE_READERS = {
  co2: (w) => w.co2 * w.diag.g / 1e5,
  n2: (w) => w.n2 * w.diag.g / 1e5,
  o2: (w) => w.o2 * w.diag.g / 1e5,
  ch4: (w) => w.ch4 * w.diag.g / 1e5,
  h2: (w) => (w.h2 ?? 0) * w.diag.g / 1e5,
  water: (w) => w.water.ocean + w.water.seaIce + w.water.landIce + w.water.vapour,
};

// The four reservoirs above are *outputs* as much as inputs: volcanoes, weathering,
// cold traps and escape to space all move them while the clock runs. Their controls
// follow the planet, except while you are touching them.
function syncLiveControls() {
  const w = sim.world;
  for (const d of SLIDERS) {
    if (!d.live) continue;
    const e = els[d.key];
    if (e.editing || e.dragging) continue;
    const v = LIVE_READERS[d.live](w);
    if (Math.abs(v - params[d.key]) <= Math.abs(params[d.key]) * 1e-4) continue;
    params[d.key] = v;
    const pos = clamp(toSlider(d, v), 0, 1000);
    e.input.value = String(pos);
    e.input.style.setProperty('--fill', `${pos / 10}%`);
    e.out.value = d.fmt(v);
  }
}

// Changing a *composition* slider rewrites the reservoir; changing an external
// forcing just changes the forcing and lets the planet respond.
const RESERVOIR_KEYS = new Set(['n2Bar', 'o2Bar', 'co2Bar', 'ch4Bar', 'h2Bar', 'water', 'mass']);
function applyParams(key) {
  const w = sim.world;
  // The star is special: with a mode running, the slider sets a *target* and
  // driveStar() walks the world's value there over simulated time. Setting it
  // here as well would defeat the point -- the jump would happen anyway and the
  // ease would be cosmetic.
  if (key === 'insolation' && (easeStar || mainSeqStar)) {
    if (mainSeqStar) {
      // Moving the slider under the star re-bases it: you have decided where it
      // is, and it goes on brightening from there at the same rate.
      starAge = { baseS: params.insolation, startYear: w.time };
      sim.setParams({ insolation: params.insolation });
    } else if (Math.abs((w.params.insolation ?? 0) - params.insolation) > 1e-9) {
      slew = { from: w.params.insolation ?? 0, to: params.insolation, startYear: w.time };
    }
    starManual = { S: params.insolation, atYear: w.time };
    return;
  }
  sim.setParams({ [key]: params[key] });
  if (RESERVOIR_KEYS.has(key)) {
    const d = derive(w.params);
    if (key === 'n2Bar') w.n2 = params.n2Bar * 1e5 / d.g;
    if (key === 'o2Bar') w.o2 = params.o2Bar * 1e5 / d.g;
    if (key === 'co2Bar') { w.co2 = params.co2Bar * 1e5 / d.g; w.co2Frozen = 0; }
    if (key === 'ch4Bar') w.ch4 = params.ch4Bar * 1e5 / d.g;
    // Hydrogen is a reservoir like the rest of them, and was missing here. The
    // slider is `live`, so the readout reads it back out of the world ten times
    // a second: with nothing writing it in, dragging it on a *paused* Earth set
    // the parameter, the next readout put it back to the world's actual zero,
    // and it looked for all the world like hydrogen escaping from a planet
    // whose clock was not running.
    if (key === 'h2Bar') w.h2 = params.h2Bar * 1e5 / d.g;
    if (key === 'mass') {
      w.n2 = params.n2Bar * 1e5 / d.g; w.co2 = params.co2Bar * 1e5 / d.g;
      w.o2 = params.o2Bar * 1e5 / d.g;
      w.ch4 = params.ch4Bar * 1e5 / d.g;
      w.h2 = params.h2Bar * 1e5 / d.g;
    }
    if (key === 'water') {
      // The control shows the water still present, so set that directly and
      // leave the record of what has already been lost to space intact.
      const cur = w.water.ocean + w.water.seaIce + w.water.landIce + w.water.vapour;
      const target = Math.max(0, params.water);
      if (cur > 1e-9) {
        const f = target / cur;
        w.water.ocean *= f; w.water.seaIce *= f; w.water.landIce *= f; w.water.vapour *= f;
      } else { w.water.ocean = target; }
      w.waterInitial = Math.max(w.waterInitial ?? 0, target + w.water.lost);
    }
    sim.setParams({});
  }
  setPresetActive(null);
  markBody();
  markTouched();
  writeHash();
}

// ---------------------------------------------------------------------------
function buildPresets() {
  const host = $('#presets');
  for (const [id, p] of Object.entries(PRESETS)) {
    const b = document.createElement('button');
    b.className = 'chip'; b.dataset.preset = id;
    b.innerHTML = `<span>${p.icon}</span>${p.name}`;
    b.addEventListener('click', () => loadPreset(id));
    host.appendChild(b);
  }
}
function setPresetActive(id) {
  activePreset = id;
  document.querySelectorAll('[data-preset]').forEach((b) =>
    b.classList.toggle('active', b.dataset.preset === id));
  // An untouched preset saves under the preset's own name -- that is what
  // currentName() falls back to -- so the empty box has to offer that name and
  // not "Custom world". It said "Custom world" on every preset in the list,
  // which is the one thing the world was guaranteed not to be filed as.
  const nameEl = $('#world-name');
  if (nameEl) nameEl.placeholder = PRESETS[id]?.name || 'Custom world';
  syncShelf();
}

// The Worlds button carries the current world's name, so folding the list away
// does not cost you the one thing it was telling you.
function syncShelf() {
  const el = $('#shelf-world');
  if (el) el.textContent = currentName();
}
// Which real world, if any, this preset is. Geography is not a function of
// climate: warming Earth does not move its continents, so the map stays put
// while every slider is dragged and only changes when you load a different
// world. That is why nothing has to cross-fade as the climate runs.
let activeBody = null;
function applyBody(id) {
  const want = id && BODY_MAPS[id] ? id : null;
  if (want === activeBody) return;
  activeBody = want;
  view.setBody?.(want);
}

function loadPreset(id) {
  Object.assign(params, PRESETS[id].params);
  // A real world keeps its own geography; only invented ones get a new seed.
  if (!BODY_MAPS[id]) renderState.seed = Math.random() * 100;
  sim.reset(params);
  rebaseStar();
  applyBody(id);
  syncSliders(); setPresetActive(id); writeHash();
  // Picking a world off the shelf drops whatever the last one was called: the
  // preset's own name stands in until someone types over it.
  setWorldName('');
  markTouched();
  rememberStart();
  closeScenario();
  toast(BODY_MAPS[id] && view.bodyCapable
    ? `${PRESETS[id].icon} ${PRESETS[id].name} — real surface map`
    : `${PRESETS[id].icon} ${PRESETS[id].name}`);
}

function buildScenarios() {
  const host = $('#scenarios');
  for (const s of SCENARIOS) {
    const b = document.createElement('button');
    b.className = 'chip'; b.dataset.scenario = s.id;
    b.innerHTML = `<span>${s.icon}</span><span><b>${s.name}</b><span>${s.brief.slice(0, 78)}…</span></span>`;
    b.addEventListener('click', () => startScenario(s.id));
    host.appendChild(b);
  }
}
// A scenario driving one of its own controls, on the simulation's clock. Kept
// out of the frame loop entirely: see stepOnce in clock.js for why that matters.
// It stops the moment the scenario is decided, and it never fights a hand on the
// slider.
function scenarioDrive(w) {
  if (!activeScenario || !activeScenario.evolve || scenarioResult) return;
  const e = els[activeScenario.evolveKey ?? 'biosphere'];
  if (e && (e.editing || e.dragging)) return;
  w.params.biosphere = activeScenario.evolve(w);
}

function startScenario(id) {
  const s = SCENARIOS.find((x) => x.id === id);
  activeScenario = s; scenarioResult = null;
  Object.assign(params, s.params);
  renderState.seed = Math.random() * 100;
  sim.reset(params);
  rebaseStar();
  syncSliders(); setPresetActive(null);
  rememberStart(); markTouched();
  document.querySelectorAll('[data-scenario]').forEach((b) => b.classList.toggle('active', b.dataset.scenario === id));
  const banner = $('#scenario-banner');
  banner.hidden = false;
  banner.querySelector('.sc-icon').textContent = s.icon;
  banner.querySelector('.sc-name').textContent = s.name;
  banner.querySelector('.sc-brief').textContent = s.brief;
  toast(`${s.icon} ${s.name} — ${s.hint}`, 7000);
}
function closeScenario() {
  activeScenario = null; scenarioResult = null;
  $('#scenario-banner').hidden = true;
  document.querySelectorAll('[data-scenario]').forEach((b) => b.classList.remove('active'));
}

// ---------------------------------------------------------------------------
// URL hash so a world can be shared
const URL_BASE = PRESETS.earth.params;
function writeHash() {
  const keep = {};
  for (const k of Object.keys(EARTH)) {
    const v = k === 'insolation' ? sim.world.params.insolation : params[k];
    if (v !== URL_BASE[k]) keep[k] = v;
  }
  const s = Object.entries(keep).map(([k,v]) => k + '=' + (typeof v === 'number' ? +v.toPrecision(6) : v)).join('&');
  history.replaceState(null, '', location.pathname + location.search + (s ? '#' + s : ''));
}
function paramsFromHash() {
  const out = {};
  for (const [k,v] of new URLSearchParams(location.hash.replace(/^#/, ''))) {
    if (!Object.prototype.hasOwnProperty.call(EARTH, k) || !v.trim()) continue;
    out[k] = v === 'true' ? true : v === 'false' ? false : Number(v);
  }
  return sanitizeParams(out);
}

// ---------------------------------------------------------------------------
// Readout
function fmtTime(y) {
  if (y < 1e3) return `${y.toFixed(y < 10 ? 1 : 0)} yr`;
  if (y < 1e6) return `${(y / 1e3).toFixed(y < 1e5 ? 1 : 0)} kyr`;
  if (y < 1e9) return `${(y / 1e6).toFixed(y < 1e8 ? 1 : 0)} Myr`;
  return `${(y / 1e9).toFixed(2)} Gyr`;
}
// What the air is made of, by volume -- which for an ideal gas is just the
// partial pressures over the total. Water vapour is in it, because on a warm
// world it stops being a trace gas and becomes most of the atmosphere, and a
// composition readout that hid that would be misleading exactly where it
// matters most.
function composition(dg) {
  const pH2O = dg.pH2O.reduce((a, b) => a + b, 0) / dg.pH2O.length;
  const parts = [
    // The background reservoir is every gas that neither condenses nor absorbs
    // much -- nitrogen, oxygen and argon together -- so it is labelled for what
    // it is rather than pretending Earth's is pure nitrogen.
    ['N₂', dg.pN2, '#7f9ccc', 'nitrogen and argon: the gas that neither condenses nor absorbs'],
    ['CO₂', dg.pCO2, '#e0894a', 'carbon dioxide'],
    ['H₂O', pH2O * (1 - (dg.superFrac || 0)), '#4fa8d8', 'water vapour'],
    ['H₂O·sc', pH2O * (dg.superFrac || 0), '#c98ad0', 'water past its critical point: neither liquid nor gas'],
    ['O₂', dg.pO2, '#6fc7a0', 'free oxygen: made by life, or left behind when a lost ocean\u2019s hydrogen escaped'],
    ['CH₄', dg.pCH4, '#c9b04a', 'methane'],
    // Hydrogen was missing from this list, which left it out of the bar, out of
    // the numbers, and out of `total` -- so on a world holding a quarter of a
    // bar of it the remaining gases were renormalised over an atmosphere that
    // did not include it, and reported themselves summing to 100.09%.
    ['H₂', dg.pH2, '#e0899f', 'hydrogen: no bands of its own, but its collision-induced absorption '
      + 'plugs the 8-12 µm window CO₂ and water leave open'],
  ];
  const total = parts.reduce((a, p) => a + Math.max(p[1], 0), 0);
  if (!(total > 0)) return '<span class="comp-none">no atmosphere</span>';

  // A share as a percentage, kept honest at the small end: 0.04% CO₂ is the
  // whole of the modern greenhouse and rounding it to 0% would be absurd.
  const pct = (f) => {
    const v = f * 100;
    if (v >= 99.95) return '100';
    if (v >= 10) return v.toFixed(0);
    if (v >= 1) return v.toFixed(1);
    if (v >= 0.01) return v.toFixed(2);
    if (v > 0) return v.toExponential(0).replace('e-', '\u00d710⁻');
    return '0';
  };
  const shown = parts.map(([n, p, c, t]) => ({ n, c, t, f: Math.max(p, 0) / total }))
                     .filter((e) => e.f >= 1e-6)
                     .sort((a, b) => b.f - a.f);
  const bar = shown.filter((e) => e.f > 0.004)
    .map((e) => `<i style="width:${(e.f * 100).toFixed(2)}%;background:${e.c}"></i>`).join('');
  const text = shown.map((e) =>
    `<span title="${e.t}"><b style="color:${e.c}">${e.n}</b> ${pct(e.f)}%</span>`).join('');
  return `<div class="comp-bar">${bar}</div><div class="comp-list">${text}</div>`;
}

// The two domains of life, on the same bar the atmosphere gets.
//
// Reported as standing biomass rather than as production, because that is what
// "how much life is there" means to anyone asking, and because it is the number
// with a definitive answer to check against: Bar-On, Phillips & Milo 2018 put
// Earth at 550 Gt C, 450 of it plants. A living Earth here reads 473 Gt C of
// eukaryote against their 468, and 77 of prokaryote against their 77.
function biomass(dg) {
  const tot = Math.max(dg.bio ?? 0, 0);
  if (!(tot > 0)) return '<span class="comp-none">nothing alive</span>';
  const euk = clamp(dg.euk ?? 0, 0, tot), prok = Math.max(tot - euk, 0);
  const gt = (v) => v * EARTH_BIOMASS_GTC >= 10 ? (v * EARTH_BIOMASS_GTC).toFixed(0)
    : (v * EARTH_BIOMASS_GTC).toPrecision(2);
  const parts = [
    ['Prokaryotes', prok, '#7fb2c9', 'Bacteria and archaea. No nucleus, no oxygen required, and they '
      + 'hold the deep subsurface whatever happens at the surface — which is why a share of every '
      + 'biosphere here stays theirs.'],
    ['Eukaryotes', euk, '#8fcf6a', 'Cells with a nucleus and mitochondria: plants, animals, fungi, '
      + 'protists. The mitochondrion is an oxygen-respiring endosymbiont, so they need oxygen; none '
      + 'is known above 60 °C where prokaryotes reach 122; and a planet has to evolve them once '
      + 'before it has them at all.'],
  ];
  const bar = parts.filter((e) => e[1] / tot > 0.004)
    .map((e) => `<i style="width:${(e[1] / tot * 100).toFixed(2)}%;background:${e[2]}"></i>`).join('');
  const list = parts.map(([n, v, c, t]) =>
    `<span title="${t}"><b style="color:${c}">${n}</b> ${(v / tot * 100).toFixed(0)}% · ${gt(v)} Gt C</span>`).join('');
  // When there are none, say which of the three gates is shut. Otherwise a world
  // that has just crossed the Great Oxidation reads "0% eukaryote" for seven
  // hundred million years with no clue that it is waiting rather than barred.
  let why = '';
  if (euk / tot < 0.005) {
    why = eukaryoteOxygen(dg.pO2 ?? 0) < 0.02
        ? 'anoxic — nothing here can respire'
      : (dg.eukReady ?? 0) < 0.5
        ? 'the oxygen is new; a nucleus has not evolved yet'
        : 'too hot, or too little CO\u2082 left for anything but microbes';
    why = `<div class="comp-list"><span>${why}</span></div>`;
  }
  return `<div class="comp-bar">${bar}</div><div class="comp-list">${list}</div>${why}`;
}

function stat(k, v, cls = '') { return `<div class="stat ${cls}"><div class="k">${k}</div><div class="v">${v}</div></div>`; }

function updateReadout() {
  const w = sim.world;
  driveStar(w);
  const dg = w.diag, d = dg.d;
  const st = classify(w);

  const banner = $('#state-banner');
  banner.querySelector('.swatch').style.background = st.color;
  banner.querySelector('.swatch').style.color = st.color;
  banner.querySelector('.txt').textContent = st.name;
  banner.querySelector('.state-reason').textContent = reasonText(w, st);

  if (!discovered.has(st.id)) {
    discovered.add(st.id); saveDiscovered(discovered);
    if (markFound($('#statelog'), st.id)) toast(`New climate discovered — ${st.name}`, 4200);
    $('#found-count').textContent = String(discovered.size);
  }

  const lossGyr = (w.escape?.water ?? 0) * 1e9 / d.eoColumn;
  const rl = runawayLimit(dg.pCO2, dg.pN2 + dg.pCH4);
  // Sunlight *and* the planet's own heat. A tidally heated world can be past the
  // Simpson-Nakajima limit on its interior alone, and a margin computed from
  // insolation would read comfortable while the ocean boiled.
  const margin = rl.flux - (dg.absorbed + dg.Fint);

  $('#stats').innerHTML =
    stat('Mean surface', `${(dg.Tmean - 273.15).toFixed(1)}<small> °C</small>`) +
    // On a locked world the mean is a number no part of the planet has. It sits
    // between a day side that never sets and a night side that never sees the
    // star, and on TRAPPIST-1b those are 237 °C and −186 °C -- so a mean of
    // −1.5 °C reads as temperate and describes nowhere. Day and night side get
    // their own readouts there, and Range keeps its place on a rotating world
    // where it means the pole-to-equator spread instead.
    //
    // Both are the four-band averages classify() already uses to decide between
    // eyeball, lobster and twilight states, so the readout and the label cannot
    // disagree about which side is which.
    (dg.lam > 0.5
      ? stat('Day side', `${(st.Tsub - 273.15).toFixed(0)}<small> °C</small>`) +
        stat('Night side', `${(st.Tanti - 273.15).toFixed(0)}<small> °C</small>`,
          st.Tanti < 195 && dg.pCO2 > 0 ? 'warn' : '')
      : stat('Range', `${(dg.Tmin - 273.15).toFixed(0)} → ${(dg.Tmax - 273.15).toFixed(0)}<small> °C</small>`)) +
    stat('Land / ocean', `${(dg.landFrac * 100).toFixed(0)}<small> %</small> / ${(dg.flooded * 100).toFixed(0)}<small> %</small>`,
      dg.landFrac > 0.98 && w.water.lost > 0.02 ? 'warn' : '') +
    stat('Sea ice / land ice', `${(dg.seaIceFrac * 100).toFixed(0)}<small> %</small> / ${(dg.landIceFrac * 100).toFixed(0)}<small> %</small>`) +
    stat('Ice cover', `${(dg.iceMean * 100).toFixed(0)}<small> %</small>`) +
    stat('Cloud cover', `${(dg.cloud.reduce((a, b) => a + b, 0) / NBANDS * 100).toFixed(0)}<small> %</small>`) +
    stat('Surface pressure', `${dg.pTotMean >= 1 ? dg.pTotMean.toFixed(2) : (dg.pTotMean * 1e3).toFixed(1)}<small> ${dg.pTotMean >= 1 ? 'bar' : 'mbar'}</small>`) +
    stat('CO₂', dg.pCO2 >= 0.01 ? `${dg.pCO2.toFixed(2)}<small> bar</small>` : `${(dg.pCO2 * 1e6).toFixed(0)}<small> ppm</small>`) +
    stat('Composition', composition(dg), 'wide') +
    // Only once somebody has asked for a biosphere at all.
    ((w.params.biosphere ?? 0) > 0 || (dg.bio ?? 0) > 0
      ? stat('Life', biomass(dg), 'wide') : '') +
    // What is left in the mantle and crust. Worth showing once a world has
    // started seriously outgassing -- it is what stops the CO2.
    (w.carbonDeep != null && w.carbonDeep < 0.97 * carbonBudget(w.params.mass)
      ? stat('Carbon left below',
          `${(w.carbonDeep / carbonBudget(w.params.mass) * 100).toFixed(0)}<small> %</small>`,
          w.carbonDeep < 0.02 * carbonBudget(w.params.mass) ? 'warn' : '')
      : '') +
    // Only worth the line while there is anyone burning anything.
    // `w.fossil` is null until the first step has run, and reading it raw showed
    // a brand-new world as "exhausted" -- null fails every > comparison. The
    // reserve it is about to be given is what should be shown.
    (() => {
      const start = FOSSIL_TOTAL * (1 - (w.params.fossilUsed ?? 0));
      const left = w.fossil ?? start;
      if (w.params.fossilInfinite) return stat('Fossil carbon left', 'unlimited', 'warn');
      if (!((w.params.emissions ?? 0) > 0 || left < FOSSIL_TOTAL - 1e-6)) return '';
      return stat('Fossil carbon left',
        left > 1e-6 ? `${(left / FOSSIL_TOTAL * 100).toFixed(0)}<small> %</small>` : 'exhausted',
        left <= 1e-6 ? 'warn' : '');
    })() +
    stat('Absorbed', `${dg.absorbed.toFixed(1)}<small> W/m²</small>`) +
    stat('Emitted', `${dg.emitted.toFixed(1)}<small> W/m²</small>`) +
    // Shown against Earth's, because the absolute number means little on its
    // own: 2 W/m2 sounds negligible next to 240 of sunlight and is twenty times
    // Earth's interior, enough to keep Io permanently molten.
    stat('Internal heat', (() => {
      const f = dg.Fint, rel = f / 0.092;
      const mag = f <= 0 ? 'none'
        : f >= 1 ? `${f.toFixed(f < 10 ? 2 : 0)}<small> W/m²</small>`
        : `${(f * 1e3).toFixed(f * 1e3 < 10 ? 1 : 0)}<small> mW/m²</small>`;
      if (f <= 0) return mag;
      return `${mag}<small> · ${rel < 10 ? rel.toFixed(1) : rel.toFixed(0)}× Earth</small>`;
    })(), dg.Fint > 20 ? 'warn' : '') +
    stat('Runaway margin', `${margin > 0 ? '+' : ''}${margin.toFixed(1)}<small> W/m²</small>`,
      margin < 0 ? 'bad' : margin < 15 ? 'warn' : '') +
    stat('Water left', `${(dg.totalWater).toFixed(dg.totalWater < 1 ? 3 : 2)}<small> EO</small>`,
      w.water.lost > 0.02 ? 'warn' : '') +
    stat('Water loss', lossGyr > 1e-4 ? `${lossGyr.toFixed(3)}<small> EO/Gyr</small>` : 'negligible',
      lossGyr > 0.05 ? 'bad' : lossGyr > 1e-3 ? 'warn' : '') +
    stat('Stratospheric H₂O', `${(w.escape?.fStrat ?? 0).toExponential(1)}`,
      (w.escape?.fStrat ?? 0) > 1e-3 ? 'bad' : '');

  $('#derived').innerHTML =
    `<div>gravity <b>${d.g.toFixed(2)} m/s²</b></div>` +
    `<div>radius <b>${(d.R / 6.371e6).toFixed(2)} R⊕</b></div>` +
    `<div>escape v <b>${(d.vesc / 1000).toFixed(1)} km/s</b></div>` +
    `<div>ocean <b>${(w.water.ocean * 2750).toFixed(0)} m</b></div>`;

  syncLiveControls();
  $('#simtime').textContent = fmtTime(w.time);

  // When the planet is in a stiff transition the integrator cannot keep up with
  // the requested acceleration. Say so, rather than letting it look frozen.
  const rateOut = $('#rate-out');
  // What the last frame advanced, over the real seconds it was paid for. It
  // divided by a tenth of a second, the readout's own period, when the number
  // is per FRAME: at 60 Hz that read six times low, and the "running as fast
  // as it can" rate was a sixth of the truth.
  const achieved = sim.actualRate / Math.max(sim.lastRealDt || 0, 1e-3);
  if (!sim.paused && !settling && sim.throttled && achieved < sim.rate * 0.5) {
    rateOut.textContent = `${fmtTime(Math.max(achieved, 0))} / s`;
    rateOut.classList.add('throttled');
    rateOut.title = 'The climate is changing too fast to skip over — the simulation is running as quickly as it accurately can.';
  } else {
    rateOut.textContent = `${fmtTime(sim.rate)} / s`;
    rateOut.classList.remove('throttled');
    rateOut.title = '';
  }

  syncFossil();
  syncBio();

  // scenario progress
  if (activeScenario) {
    // Some scenarios move a control on their own. The Great Oxidation is one:
    // the cyanobacteria are not waiting for permission, and a player who does
    // nothing has to watch it happen rather than being left with a stable world.
    //
    // The *value* is set by sim.drive, once per simulation step, which is what
    // makes it a function of simulated time rather than of the frame rate. This
    // used to apply it here instead -- ten times a real second, which at the top
    // of the rate slider is once every 29 Myr, and a curve with a 30 Myr
    // e-folding sampled every 29 Myr is a staircase. All that is left here is
    // showing the control where the simulation has already put it.
    if (activeScenario.evolve) {
      const e = els.biosphere;
      const v = w.params.biosphere ?? params.biosphere;
      if (!e.editing && !e.dragging && Math.abs(v - params.biosphere) > 1e-6) {
        params.biosphere = v;
        const pos = clamp(toSlider(e.def, v), 0, 1000);
        e.input.value = String(pos);
        e.input.style.setProperty('--fill', `${pos / 10}%`);
        e.out.value = e.def.fmt(v);
      }
    }
    const el = $('#scenario-banner .sc-status');
    if (!scenarioResult) {
      if (activeScenario.fail && activeScenario.fail(w)) scenarioResult = 'lose';
      else if (activeScenario.check(w)) scenarioResult = 'win';
      else if (w.time > activeScenario.limit) scenarioResult = 'lose';
      // Winning stops the clock, but only on the frame it is won. This used to
      // live in the banner branch below, which runs ten times a second for as
      // long as the win stands -- so pressing play un-paused the world for a
      // tenth of a second and then it snapped back, and the button looked
      // broken. Once you have won you are allowed to keep playing.
      if (scenarioResult === 'win') { sim.paused = true; endSettle(); syncPlay(); }
    }
    el.className = 'sc-status' + (scenarioResult ? ' ' + scenarioResult : '');
    if (scenarioResult === 'win') { el.textContent = `✓ Complete — ${fmtTime(w.time)} elapsed`; }
    else if (scenarioResult === 'lose') { el.textContent = `✕ Failed — ${fmtTime(w.time)} elapsed. Reset to try again.`; }
    else el.textContent = `${fmtTime(w.time)} / ${fmtTime(activeScenario.limit)} — in progress`;
  }
}

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

// ---------------------------------------------------------------------------
// Controls
// The reserve, drawn under the Industrial CO2 slider. Cheap enough to do every
// frame, and it is the one number that explains why the CO2 stops climbing.
// ---------------------------------------------------------------------------
// Save slots.
//
// Five of them, in localStorage. A slot holds the whole world rather than just
// the controls: the clock, the band temperatures, where the water is, how much
// of the ice sheet has grown, what is left of the fossil reserve and the carbon
// below. Saving only the sliders would have given you a world that looked right
// and had forgotten everything it had been through, which for a model whose
// whole subject is history would be the wrong thing to keep.
const slotKey = (i) => storeKey(`slot${i}.v1`);
let armedToSave = false;

function readSlot(i) {
  try { return parseSaveFile(localStorage.getItem(slotKey(i)) || 'null')?.[0] ?? null; } catch { return null; }
}

// What this planet is called. The player's, not the preset's: type a name and
// it travels with the world into the slots, the export file and back out of
// them. Empty means "no name given", and the preset's own name stands in --
// which is why this is stored empty rather than pre-filled, so that loading
// Venus after naming nothing still says Venus.
let worldName = '';

// Names reach innerHTML in syncSlots, and a name is the one string in this
// program that a person types. Everything else rendered there is generated.
const escHtml = (t) => String(t).replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// The name as it should be written down: what was typed, or the preset it came
// from, or nothing in particular.
function currentName() {
  return worldName.trim() || PRESETS[activePreset]?.name || 'Custom world';
}

function setWorldName(name, { toInput = true } = {}) {
  worldName = (name ?? '').slice(0, 28);
  const el = $('#world-name');
  if (el && toInput && el.value !== worldName) el.value = worldName;
  syncShelf();
}

function snapshot() {
  // The world itself comes from captureWorld, so the slots, the export file and
  // the history scrubber cannot drift apart about what a world is. What is
  // added here is the part that is not physics: which world this is called, and
  // which set of continents was drawn for it.
  return {
    v: 1, at: Date.now(),
    name: currentName(),
    seed: renderState.seed,
    ...captureWorld(sim.world),
  };
}

// ---------------------------------------------------------------------------
// Standing somewhere in a world's own past.
//
// The temperature chart has always drawn where a planet has been. This makes
// that history somewhere you can go: whole world states are kept as it runs,
// and dragging on the chart puts the simulation back into one of them. From
// there, move a slider and the world takes a different route -- which is the
// only way to ask the question this model is really for, "what would it have
// taken for this not to happen".
//
// Declared here rather than lower down because applyWorldState() below touches
// them: a `let` used before its declaration line has run is a temporal dead
// zone, which is a crash and not a warning, and this project has shipped one.
let restorePoints = [];       // whole worlds, oldest first
let suspendCapture = false;   // no snapshots of a half-written world
let scrubMark = null;         // where the handle is while dragging, else null

// The physics half: put a saved world state back into the simulation.
//
// Split out from restore() because going back along a world's own history is
// not the same act as loading a save slot, and wants none of the rest of it --
// a rewind must not drop Earth's surface map, must not move what Reset goes
// back to, and must not stop calling this planet Earth. It is the same physics
// either way, which is exactly the part that should not be written twice.
function applyWorldState(s) {
  suspendCapture = true;
  // The live params object is handed through rather than replaced: the sliders
  // read and write it, and it is what makes a change made after a rewind reach
  // the simulation at all.
  Object.assign(params, EARTH, s.params);
  renderState.seed = s.seed ?? renderState.seed;
  applyWorld(sim, s, params);
  suspendCapture = false;
}

function restore(s) {
  closeScenario();
  applyWorldState(s);
  rebaseStar();
  // The name came out of the slot with the rest of the world. setPresetActive
  // below clears the preset, so without this a loaded world would fall back to
  // "Custom world" and the name you saved it under would be gone.
  setWorldName(s.name ?? '');
  // A loaded world has no past in this session yet: the run it came from
  // happened before, and its history did not travel in the slot.
  restorePoints = [snapshot()];
  scrubMark = null;
  applyBody(null);
  syncSliders(); setPresetActive(null); writeHash(); rememberStart();
  sim.paused = resetPaused; syncPlay();
}

function buildSlots() {
  const host = $('#slots');
  host.innerHTML = '';
  for (let i = 1; i <= SLOTS; i++) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'slot'; b.dataset.slot = String(i);
    host.appendChild(b);
    b.addEventListener('click', () => {
      if (armedToSave) {
        try { localStorage.setItem(slotKey(i), JSON.stringify(snapshot())); }
        catch { toast('Could not save — storage is full or blocked'); return; }
        armedToSave = false;
        if (i === AUTOSAVE_SLOT) { dirty = false; lastAutosave = Date.now(); }
        // Saving deliberately is a statement about where you want to be able to
        // get back to, so it becomes the reset point without your having to load
        // it back first. Loading one does the same, in restore() below, and both
        // record the same thing -- so save-then-reset and load-then-reset land
        // in the same world.
        //
        // The autosave does *not* do this, which is the whole reason it is a
        // separate function: it fires every thirty seconds on a running clock,
        // and a reset button whose meaning quietly moved every thirty seconds
        // would be worse than useless.
        rememberStart();
        syncSlots();
        toast(`Saved to slot ${i} — reset comes back here now`);
        return;
      }
      const s = readSlot(i);
      if (!s) { toast(`Slot ${i} is empty — press Save… first`); return; }
      restore(s);
      // Freshly loaded and unchanged: nothing to write back yet, and the clock
      // has not moved. Marking it clean here is what stops loading slot 3 from
      // copying itself into slot 1 a moment later.
      dirty = false; lastAutosave = Date.now();
      toast(`Loaded slot ${i} — ${s.name}, ${fmtTime(s.time || 0)} in`);
    });
  }
  syncSlots();
}

function syncSlots() {
  for (let i = 1; i <= SLOTS; i++) {
    const b = $(`.slot[data-slot="${i}"]`);
    if (!b) continue;
    const s = readSlot(i);
    b.classList.toggle('empty', !s);
    b.classList.toggle('armed', armedToSave);
    // Slot 1 says what it is. Saving into it by hand still works and is not
    // fought over: what you would be saving is the world that is running, which
    // is the same world the next autosave writes.
    // The badge span is emitted on every slot, empty where it does not apply, so
    // all five keep the same four grid columns and the elapsed time stays in
    // line down the row.
    const auto = `<span class="slot-auto">${i === AUTOSAVE_SLOT ? 'auto' : ''}</span>`;
    b.innerHTML = `<span class="slot-n">${i}</span>` + (s
      ? `<span class="slot-name">${escHtml(s.name ?? '')}</span>${auto}` +
        `<span class="slot-sub">${fmtTime(s.time || 0)}</span>`
      : `<span class="slot-name">empty</span>${auto}<span class="slot-sub">—</span>`);
    const note = i === AUTOSAVE_SLOT
      ? '\nKept up to date on its own, every 30 s and when you leave the page.' : '';
    b.title = (s ? `${s.name} — ${fmtTime(s.time || 0)} elapsed, saved ${new Date(s.at).toLocaleString()}`
                 : `Slot ${i} is empty`) + note;
  }
  const btn = $('#btn-slot-save');
  if (btn) { btn.textContent = armedToSave ? 'pick a slot' : 'Save…'; btn.classList.toggle('busy', armedToSave); }
}

// ---------------------------------------------------------------------------
// Autosave, into slot 1.
//
// The rule that matters is the one that stops it being a hazard: it will not
// write until the world has actually been touched. Open the page, look at it,
// close it again, and the autosave from last session is still there. Without
// that guard the first tick of a fresh page would overwrite whatever you had
// with a default Earth you never asked for -- which is precisely the way an
// autosave turns from a convenience into a way of losing things.
//
// Thirty seconds. A snapshot is about 1.1 kB and the whole set of five is 5.4,
// so the cost is nothing; the interval is about how much work you would rather
// not repeat, not about the write.
const AUTOSAVE_SLOT = 1;
const AUTOSAVE_MS = 30000;
let dirty = false;            // has the world moved since the last write?
let touched = false;          // has anyone actually done anything this session?
let lastAutosave = 0;

// Two flags, and the second one is the whole safety of this.
//
// A fresh page starts *running* -- the clock moves from the first frame -- so
// "the world has changed" is true within milliseconds of opening the tab. On
// that alone, opening the page and walking away for half a minute would write a
// default Earth over the world you left there yesterday. Which is exactly how
// an autosave stops being a convenience.
//
// So the clock moving makes the world dirty, but only a deliberate act -- a
// slider, a preset, a scenario, a reset, a settle -- makes the session count as
// touched, and nothing is written until both are true. Open it, look at it,
// close it: your autosave is still yesterday's.
function markDirty() { dirty = true; }
function markTouched() { dirty = true; touched = true; }

function autosave(force = false) {
  if (!dirty || !touched) return false;
  const now = Date.now();
  if (!force && now - lastAutosave < AUTOSAVE_MS) return false;
  try { localStorage.setItem(slotKey(AUTOSAVE_SLOT), JSON.stringify(snapshot())); }
  catch { return false; }      // full or blocked: stay quiet, this is a background job
  lastAutosave = now; dirty = false;
  syncSlots();
  return true;
}

// Closing the tab, switching apps, locking the phone. This is the one that
// actually catches most sessions, because few of them end on a round thirty
// seconds. `visibilitychange` is the reliable one on mobile -- `beforeunload`
// is not fired at all by iOS Safari when an app is swiped away.
addEventListener('visibilitychange', () => { if (document.hidden) autosave(true); });
addEventListener('pagehide', () => autosave(true));

// ---------------------------------------------------------------------------
// Export and import: every save in one file.
//
// The address bar already carries one world, and it stays the way to send
// somebody a single planet -- it needs no file and no download. This is the
// other thing: handing over a whole set at once, or keeping one somewhere that
// is not this browser's localStorage, which is a place saves go to die when a
// browser clears site data.
function exportSaves() {
  const worlds = [];
  for (let i = 1; i <= SLOTS; i++) {
    const s = readSlot(i);
    if (s) worlds.push({ slot: i, ...s });
  }
  if (!worlds.length) { toast('Nothing to export — every slot is empty'); return; }
  const doc = buildSaveFile(worlds, Date.now());
  const blob = new Blob([JSON.stringify(doc, null, 1)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 10);
  // Which build wrote it goes in the name. Two exports taken the same day from
  // two builds otherwise land in the downloads folder as the same filename and
  // one of them becomes " (1)".
  a.href = url; a.download = `planet-climate-saves-${storageScope ? storageScope + '-' : ''}${stamp}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  // Revoked on the next turn of the event loop: revoking synchronously can
  // race the download on some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`Exported ${worlds.length} world${worlds.length === 1 ? '' : 's'}`);
}

function importSaves(text) {
  const worlds = parseSaveFile(text);
  if (!worlds) { toast('That file has no worlds in it'); return; }
  const { writes, skipped } = planImport(worlds, (i) => !readSlot(i), SLOTS);
  for (const { slot, world } of writes) {
    try { localStorage.setItem(slotKey(slot), JSON.stringify(world)); }
    catch { toast('Could not import — storage is full or blocked'); syncSlots(); return; }
  }
  // An imported slot 1 is not the running world, so do not let the autosave
  // write over it a moment later.
  if (writes.some((wr) => wr.slot === AUTOSAVE_SLOT)) { dirty = false; lastAutosave = Date.now(); }
  syncSlots();
  toast(writes.length
    ? `Imported ${writes.length} world${writes.length === 1 ? '' : 's'}` +
      (skipped ? `, ${skipped} did not fit` : '')
    : 'Nothing imported — every slot is full and the file named none of them');
}

// Capture, on the sampler the clock already runs -- so restore points land on
// the same geometric schedule as the chart's own points, and every one of them
// is a moment the chart actually draws.
sim.onSample = (w) => {
  if (suspendCapture) return;
  // A reset, a preset, a scenario or a loaded slot all clear the history and
  // take one fresh sample. That is the signal that this is a different world
  // and the old restore points are not its past.
  if (w.history.length <= 1) restorePoints.length = 0;
  pushRestore(restorePoints, snapshot(), RESTORE_CAP);
};

// Going back. `commit` is false while the pointer is still down -- the world
// moves, so you can see what it was, but nothing is thrown away until you let
// go somewhere.
let scrubAt = null;           // the point currently applied, to avoid redoing it

function scrubTo(t, commit) {
  const p = findRestore(restorePoints, t);
  if (!p) return;
  // A drag crosses many pixels per restore point. Rebuilding the world for a
  // point it is already standing in would be pure waste, and this is what makes
  // the drag cost the number of points passed rather than the number of pointer
  // events -- a few dozen instead of a few hundred.
  if (p !== scrubAt) {
    const w = sim.world;
    const past = w.history.filter((h) => h.t <= p.time);
    const future = w.history;            // kept whole until the pointer lifts
    applyWorldState(p);
    // sim.reset() inside applyWorldState empties the history and takes one
    // sample. Put the run back, because the chart is the thing being dragged on
    // and it must not collapse to a single point under the pointer.
    sim.world.history = commit ? past : future;
    scrubAt = p;
    syncSliders();
  }
  if (!commit) { scrubMark = p.time; return; }

  // Letting go is what actually costs the future.
  const w = sim.world;
  sim.world.history = w.history.filter((h) => h.t <= p.time);
  truncateAfter(restorePoints, p.time);
  scrubMark = null; scrubAt = null;
  markTouched();
  // Only on release. writeHash() goes through history.replaceState, which
  // browsers rate-limit -- Safari at around a hundred calls per thirty seconds
  // -- and a drag across a chart generates far more pointer events than that.
  // Calling it per move would silently stop updating the URL, or throw.
  writeHash();
}

// The chart is the control. Pointer events rather than click, so it can be
// dragged: the whole point is moving back and forth along the run to find the
// moment before it went wrong, and a single click cannot do that.
// Which band the pointer is over on the zonal profile, or null. Read by the
// chart tick and redrawn on the spot as the pointer moves, because waiting for
// the next ten-hertz tick to move a crosshair feels broken.
let profileHover = null;
function bindProfileHover() {
  const cv = $('#chart-profile');
  if (!cv) return;
  const redraw = () => drawProfile(cv, sim.world, profileHover);
  const at = (e) => {
    const r = cv.getBoundingClientRect();
    return profileBandAtX(e.clientX - r.left, r.width);
  };
  cv.addEventListener('pointermove', (e) => {
    const b = at(e);
    if (b === profileHover) return;
    profileHover = b;
    redraw();
  });
  // Touch: a tap should read a band out too, and it has to let go of it again
  // or the crosshair is stuck wherever the last finger was.
  cv.addEventListener('pointerdown', (e) => { profileHover = at(e); redraw(); });
  const clear = () => { if (profileHover === null) return; profileHover = null; redraw(); };
  cv.addEventListener('pointerleave', clear);
  cv.addEventListener('pointercancel', clear);
}

function bindScrub() {
  const cv = $('#chart-history');
  if (!cv) return;
  let dragging = false;
  const timeAt = (e) => {
    const r = cv.getBoundingClientRect();
    return historyTimeAtX(e.clientX - r.left, Math.max(sim.world.time, 10), r.width);
  };
  cv.addEventListener('pointerdown', (e) => {
    if (sim.world.history.length < 2 || restorePoints.length < 2) return;
    dragging = true;
    // Paused while scrubbing, or the clock would run the world forward out
    // from under the handle.
    sim.paused = true; syncPlay();
    cv.setPointerCapture(e.pointerId);
    scrubTo(timeAt(e), false);
  });
  cv.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    e.preventDefault();
    scrubTo(timeAt(e), false);
  });
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    scrubTo(timeAt(e), true);
    toast(`Back to ${fmtTime(sim.world.time)} — change something, then press play`);
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
}

// The living biosphere, under the control that asks for one.
function syncBio() {
  const fill = $('#bio-fill'), left = $('#bio-left');
  if (!fill) return;
  const want = Math.max(params.biosphere ?? 0, 0);
  const alive = sim.world.diag?.bio ?? want;
  const f = want > 0 ? Math.max(0, Math.min(1, alive / want)) : 0;
  fill.style.width = `${f * 100}%`;
  const dead = want > 0 && f < 0.005;
  fill.classList.toggle('spent', dead);
  left.classList.toggle('spent', dead);
  left.textContent = want <= 0 ? 'none'
    : dead ? 'dead'
    : `${(alive).toFixed(alive < 0.1 ? 3 : 2)}× alive`;
}

function syncFossil() {
  const fill = $('#fossil-fill'), left = $('#fossil-left'), inf = $('#chk-fossil-inf');
  if (!fill) return;
  if (inf) inf.checked = !!params.fossilInfinite;
  if (params.fossilInfinite) {
    fill.style.width = '100%';
    fill.classList.remove('spent');
    left.textContent = '∞';
    left.classList.remove('spent');
    return;
  }
  const start = FOSSIL_TOTAL * (1 - (params.fossilUsed ?? 0));
  const f = Math.max(0, Math.min(1, (sim.world.fossil ?? start) / FOSSIL_TOTAL));
  fill.style.width = `${f * 100}%`;
  const spent = f <= 1e-6;
  fill.classList.toggle('spent', spent);
  left.textContent = spent ? 'exhausted' : `${(f * 100).toFixed(f > 0.1 ? 0 : 1)} %`;
  left.classList.toggle('spent', spent);
}

function syncPlay() {
  const b = $('#btn-play');
  b.textContent = sim.paused ? '▶  Play' : '❚❚  Pause';
  b.classList.toggle('paused', sim.paused);
  b.title = sim.paused ? 'Resume the simulation (space)' : 'Pause the simulation (space)';
}

function updateQualityButton() {
  const b = $('#btn-quality');
  const low = view.quality === 'low';
  b.textContent = low ? '◇' : '◆';
  b.setAttribute('aria-pressed', String(low));
  b.title = low ? 'Detail: low — click for high' : 'Detail: high — click for low';
}

function updateGfxButton() {
  const b = $('#btn-gfx');
  const on = view.wantTextures && view.texturesLoaded;
  b.textContent = on ? '🛰' : '◍';
  b.setAttribute('aria-pressed', String(on));
  b.title = on ? 'Surface: generated maps — click for procedural'
               : 'Surface: procedural — click for generated maps';
}

function bindControls() {
  $('#btn-play').addEventListener('click', () => { sim.paused = !sim.paused; syncPlay(); markTouched(); });
  $('#btn-reset').addEventListener('click', () => {
    // Same world, same starting parameters, clock back to zero -- including the
    // continents, so it really is the planet you began with.
    Object.assign(params, initialParams);
    renderState.seed = initialSeed;
    sim.reset(params);
    rebaseStar();
    syncSliders();
    scenarioResult = null; endSettle(); sim.paused = resetPaused; syncPlay();
    writeHash(); markTouched();
    toast(resetPaused ? 'Reset to the starting world — paused'
                      : 'Reset to the starting world');
  });
  const chkReset = $('#chk-reset-paused');
  chkReset.checked = resetPaused;
  chkReset.addEventListener('change', () => {
    resetPaused = chkReset.checked;
    try { localStorage.setItem(RESET_PAUSED_KEY, resetPaused ? 'pause' : 'run'); } catch { }
  });
  $('#btn-saves-export').addEventListener('click', exportSaves);
  $('#btn-saves-import').addEventListener('click', () => $('#saves-file').click());
  $('#saves-file').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    // Cleared either way, so picking the same file twice in a row still fires.
    e.target.value = '';
    if (!f) return;
    const r = new FileReader();
    r.onload = () => importSaves(String(r.result || ''));
    r.onerror = () => toast('Could not read that file');
    r.readAsText(f);
  });

  $('#btn-slot-save').addEventListener('click', () => {
    armedToSave = !armedToSave;
    syncSlots();
    if (armedToSave) toast('Pick a slot to save into');
  });

  // --- naming the planet ----------------------------------------------------
  // Typed straight into the live name; nothing is written to a slot until the
  // world is actually saved, so this cannot disturb a run.
  // The document-level shortcut handler already returns early on INPUT targets,
  // so space and r reach the field as characters without anything extra here.
  const nameEl = $('#world-name');
  if (nameEl) nameEl.addEventListener('input', () => setWorldName(nameEl.value, { toInput: false }));

  // --- the fossil reserve ---------------------------------------------------
  $('#btn-fossil-reset').addEventListener('click', () => {
    sim.world.fossil = FOSSIL_TOTAL;
    syncFossil();
    toast('Fossil carbon put back in the ground');
  });
  // The two star modes. Neither is world state -- they are how the *control*
  // behaves -- so neither goes in the hash or the save file; what does get saved
  // is wherever the star had actually got to, which is the honest thing to keep.
  $('#chk-ease-star').addEventListener('change', (e) => {
    easeStar = e.target.checked;
    // Hand over from the Sun first. Under the Sun the slider holds where you
    // last put the star and the world has moved on without it, so working out a
    // slew before adopting that would start easing the planet back to a stale
    // number -- switching one mode on would quietly undo the other's gigayear.
    if (easeStar && mainSeqStar) {
      mainSeqStar = false; $('#chk-main-seq').checked = false; starAge = null;
      params.insolation = sim.world.params.insolation ?? params.insolation;
      syncSliders();
    }
    if (!easeStar) {
      // Turning it off honours the slider immediately, which is what someone who
      // just switched it off is asking for.
      if (slew) { params.insolation = slew.to; sim.setParams({ insolation: slew.to }); slew = null; }
      starManual = null;
      starStatus('');
    } else {
      if (Math.abs((sim.world.params.insolation ?? 0) - params.insolation) > 1e-9) {
        slew = { from: sim.world.params.insolation ?? 0, to: params.insolation, startYear: sim.world.time };
      }
      starManual = { S: params.insolation, atYear: sim.world.time };
    }
    updateReadout();
  });
  $('#chk-main-seq').addEventListener('change', (e) => {
    mainSeqStar = e.target.checked;
    if (mainSeqStar) {
      // Starts from wherever the star is now, so switching it on does not move
      // the planet -- it just stops holding it still. A slew in flight is
      // abandoned where it stands rather than completed, for the same reason.
      if (easeStar) { easeStar = false; $('#chk-ease-star').checked = false; slew = null; }
      const S = sim.world.params.insolation ?? params.insolation;
      starAge = { baseS: S, startYear: sim.world.time };
      starManual = { S, atYear: sim.world.time };
      params.insolation = S; syncSliders();
      toast(`The star is brightening now — ${(BRIGHTEN_PER_GYR * 100).toFixed(0)}% per gigayear`, 4600);
    } else {
      starAge = null; starManual = null; starStatus('');
      params.insolation = sim.world.params.insolation ?? params.insolation;
      syncSliders();
    }
    updateReadout();
  });

  $('#chk-fossil-inf').addEventListener('change', (e) => {
    params.fossilInfinite = e.target.checked;
    sim.setParams({ fossilInfinite: params.fossilInfinite });
    writeHash();
    syncFossil();
  });
  $('#chk-mantle-inf').addEventListener('change', (e) => {
    params.mantleInfinite = e.target.checked;
    sim.setParams({ mantleInfinite: params.mantleInfinite });
    writeHash(); markTouched();
  });

  $('#btn-settle').addEventListener('click', () => {
    markTouched();
    if (settling) { endSettle(); return; }        // click again to stop
    settling = true;
    settleRounds = 0;
    // Settling *is* running the world, so it cannot happen behind a paused
    // clock: without this the play button would read "Play" while the
    // simulation raced ahead, which is the one state the button must never be
    // able to show.
    if (sim.paused) { sim.paused = false; syncPlay(); }
    $('#btn-settle').classList.add('busy');
    $('#btn-settle').textContent = 'Stop';
  });

  const rate = $('#rate'), rateOut = $('#rate-out');
  const applyRate = () => {
    sim.rate = Math.pow(10, +rate.value);
    rateOut.textContent = `${fmtTime(sim.rate)} / s`;
    const lo = +rate.min, hi = +rate.max;
    rate.style.setProperty('--fill', `${((+rate.value - lo) / (hi - lo)) * 100}%`);
  };
  rate.addEventListener('input', applyRate); applyRate();

  bindPlanetDrag();

  $('#btn-spin').addEventListener('click', () => {
    view.spinPaused = !view.spinPaused;
    $('#btn-spin').setAttribute('aria-pressed', String(view.spinPaused));
    $('#btn-spin').title = view.spinPaused ? "Resume the planet's rotation" : "Pause the planet's rotation";
  });
  $('#btn-view').addEventListener('click', () => {
    view.yaw = 0; view.pitch = 0; view.spinVel = 0; view.zoom = 1;
    if (view.software) view.skyKey = '';
  });
  // Cycle through every renderer, so each can be seen on any machine.
  const RENDER_ORDER = ['gl2', 'gl1', 'software'];
  const LABELS = {
    gl2: 'WebGL2 — full detail',
    gl1: 'WebGL1 — the fallback for machines that refuse WebGL2, same shaders',
    software: 'Software — drawn on the CPU, no WebGL at all. Simulation unaffected.',
  };
  $('#btn-renderer').addEventListener('click', async () => {
    const b = $('#btn-renderer');
    const current = view.software ? 'software' : (view.api === 'WebGL1' ? 'gl1' : 'gl2');
    b.disabled = true;
    // Step through the list, skipping anything this machine cannot give us.
    let next = current, ok = false, skipped = [];
    for (let i = 1; i <= RENDER_ORDER.length; i++) {
      next = RENDER_ORDER[(RENDER_ORDER.indexOf(current) + i) % RENDER_ORDER.length];
      ok = await useRenderer(next);
      if (ok && !view.failed) break;
      skipped.push(`${next}: ${view.diagnostic || 'not available'}`);
    }
    if (skipped.length) console.warn('skipped renderers —', skipped.join(' · '));
    b.disabled = false;
    rendererChosen = true;
    followInUrl('renderer', view.software ? 'software' : (view.api === 'WebGL1' ? 'gl1' : 'gl2'));
    if (!ok || view.failed) {
      await useRenderer('software');
      toast('No GPU rendering available here — staying in software');
      followInUrl('renderer', 'software');
    } else {
      const why = skipped.length ? `  ·  skipped ${skipped[0]}` : '';
      toast(LABELS[next] + why + '  ·  reload returns to the best available');
    }
  });
  $('#btn-quality').addEventListener('click', () => {
    const next = view.quality === 'high' ? 'low' : 'high';
    view.setQuality(next);
    try { localStorage.setItem(QUALITY_KEY, next); } catch { }
    followInUrl('quality', next);
    updateQualityButton();
    toast(next === 'low'
      ? 'Low detail — smaller render, no relief shading, simpler clouds'
      : 'High detail');
  });
  $('#btn-atmo').addEventListener('click', () => {
    view.realistic = !view.realistic;
    try { localStorage.setItem(ATMO_KEY, view.realistic ? 'realistic' : 'stylised'); } catch { }
    followInUrl('atmosphere', view.realistic ? 'realistic' : 'stylised');
    if (view.software) view.skyKey = '';      // the CPU path caches its sky
    updateAtmoButton();
    toast(view.realistic
      ? 'Realistic atmosphere — true scale height. Earth\u2019s air is 0.7% of its radius, and Venus shows only cloud tops.'
      : 'Stylised atmosphere — the shell is exaggerated so you can watch it change.', 6000);
  });
  $('#btn-gfx').addEventListener('click', () => {
    if (!view.texturesLoaded) { toast('Surface maps are not available in this build'); return; }
    view.wantTextures = !view.wantTextures;
    followInUrl('graphics', view.wantTextures ? 'textured' : 'procedural');
    updateGfxButton();
    toast(view.wantTextures ? 'Generated surface maps' : 'Procedural graphics');
  });

  // 🔗 A link to this world with these settings, on the clipboard. Made on
  // demand rather than kept in the address bar, so the bar stays short.
  $('#btn-share').addEventListener('click', async () => {
    writeHash();
    const link = shareUrl(location.href, currentSettings());
    if (await copyText(link)) {
      toast('Link copied — it opens this world with these view settings', 4000);
    } else {
      // No clipboard (an insecure origin, or a browser that refuses): show
      // the link so it can be copied by hand.
      try { prompt('Copy this link', link); } catch { toast(link, 8000); }
    }
  });

  $('#scenario-banner .sc-close').addEventListener('click', closeScenario);
  // One tab at each edge, each opening the panel it points at. This used to be a
  // single button that cycled left -> right -> closed, which gave no clue what
  // the next tap would do and needed three taps to put a panel away.
  const showPanel = (side) => {
    const b = document.body;
    const want = side && !b.classList.contains(`show-${side}`);
    b.classList.remove('show-left', 'show-right');
    if (want) b.classList.add(`show-${side}`);
    $('#panel-left').setAttribute('aria-pressed', String(b.classList.contains('show-left')));
    $('#panel-right').setAttribute('aria-pressed', String(b.classList.contains('show-right')));
  };
  // --- the Worlds / Saves menus --------------------------------------------
  // They open over the panel instead of living in it. Only one at a time, and
  // anything that completes -- picking a world, picking a slot -- puts the menu
  // away, because a menu that stays open after you have chosen is just covering
  // the thing you chose. Arming a save is *not* completing: `Save…` sits outside
  // #slots precisely so that arming leaves the menu up for you to pick into.
  const MENUS = [['#btn-worlds', '#menu-worlds'], ['#btn-saves', '#menu-saves']];
  const openMenu = (want) => {
    for (const [btn, menu] of MENUS) {
      const on = menu === want;
      $(menu).hidden = !on;
      $(btn).setAttribute('aria-expanded', String(on));
    }
    $('#menu-scrim').hidden = !want;
    if (want) {
      // Anchor the menu under the shelf rather than at a guessed offset: the
      // header is a different height once the title wraps.
      const r = $('.shelf').getBoundingClientRect();
      const p = $('#controls').getBoundingClientRect();
      $('#controls').style.setProperty('--shelf-bottom', `${Math.round(r.bottom - p.top + 8)}px`);
    }
  };
  for (const [btn, menu] of MENUS) {
    $(btn).addEventListener('click', () => openMenu($(menu).hidden ? menu : null));
  }
  $('#menu-scrim').addEventListener('click', () => openMenu(null));
  $('#presets').addEventListener('click', () => openMenu(null));
  $('#slots').addEventListener('click', () => openMenu(null));
  addEventListener('keydown', (e) => { if (e.key === 'Escape') openMenu(null); });

  $('#panel-left').addEventListener('click', () => showPanel('left'));
  $('#panel-right').addEventListener('click', () => showPanel('right'));
  $('#panel-scrim').addEventListener('click', () => showPanel(null));
  addEventListener('keydown', (e) => { if (e.key === 'Escape') showPanel(null); });

  // The timebar wraps to two rows on a narrow screen, so how much room the view
  // controls have above it is not a constant. Measure it instead of guessing:
  // guessing is why the renderer button ended up clipped off the bottom.
  const bar = $('#timebar');
  if (bar) {
    const fit = () => document.documentElement.style.setProperty('--bar', `${Math.ceil(bar.getBoundingClientRect().height)}px`);
    if (typeof ResizeObserver === 'function') new ResizeObserver(fit).observe(bar);
    addEventListener('resize', fit);
    addEventListener('orientationchange', fit);
    fit();
  }

  // Coming back from another app: the GPU context may have been thrown away
  // while we were gone, and the wall clock has run on without us.
  const resumed = () => {
    last = performance.now();       // do not bill the time spent away to the sim
    view.refreshAfterResume();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') resumed();
  });
  // Android Chromium can freeze a backgrounded page outright and bring it back
  // from the back/forward cache, where visibilitychange alone is not a reliable
  // signal that anything survived.
  addEventListener('pageshow', resumed);

  addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') { e.preventDefault(); sim.paused = !sim.paused; syncPlay(); }
    if (e.key === 'r') $('#btn-reset').click();
  });
}

// ---------------------------------------------------------------------------
// Main loop. Real elapsed time in, simulated years out; the physics itself
// never sees a frame.
// ---------------------------------------------------------------------------
// Grab the planet and turn it, with a mouse or a finger. Dragging orbits the
// camera, so the star and the terminator stay put and you simply look from
// somewhere else. Flick it and it keeps going, with a little friction.
// ---------------------------------------------------------------------------
function bindPlanetDrag() {
  const cv = $('#planet');
  if (!cv || cv._dragBound) return;
  cv._dragBound = true;
  // Every pointer currently down, so a two-finger pinch can be told from a drag.
  const down = new Map();
  let lastX = 0, lastY = 0, lastT = 0, moved = 0, pinch = 0;

  const applyZoom = (factor, why) => {
    const before = view.zoom ?? 1;
    view.zoom = clamp(before * factor, MIN_ZOOM, MAX_ZOOM);
    if (view.software && view.zoom !== before) view.skyKey = '';   // the CPU path caches its sky
    if (why && (view.zoom === MIN_ZOOM || view.zoom === MAX_ZOOM) && view.zoom !== before) {
      toast(view.zoom === MIN_ZOOM ? 'As close as the view goes' : 'As far out as the view goes', 1400);
    }
  };

  const centre = () => {
    let x = 0, y = 0;
    for (const p of down.values()) { x += p.x; y += p.y; }
    return { x: x / down.size, y: y / down.size };
  };
  const spread = () => {
    const [a, b] = [...down.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };

  cv.addEventListener('pointerdown', (e) => {
    down.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const c = centre();
    lastX = c.x; lastY = c.y;
    lastT = performance.now(); moved = 0;
    view.spinVel = 0;
    if (down.size === 2) pinch = spread();
    cv.setPointerCapture(e.pointerId);
    cv.classList.add('dragging');
  });

  cv.addEventListener('pointermove', (e) => {
    if (!down.has(e.pointerId)) return;
    down.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Two fingers: pinch to zoom. The midpoint still drags, so you can move and
    // scale in one gesture the way every map does.
    if (down.size === 2) {
      const now = spread();
      if (pinch > 4 && now > 4) applyZoom(now / pinch);
      pinch = now;
    }

    const c = centre();
    const dx = c.x - lastX, dy = c.y - lastY;
    lastX = c.x; lastY = c.y;
    moved += Math.abs(dx) + Math.abs(dy);
    // Dragging should move the planet the same distance under the finger
    // whatever the zoom, so the sensitivity scales with how close you are.
    const k = 0.0075 * clamp(view.zoom ?? 1, MIN_ZOOM, MAX_ZOOM);
    view.yaw += dx * k;
    view.pitch = clamp(view.pitch + dy * k, -1.45, 1.45);   // keep the poles reachable, not flippable
    const now = performance.now();
    const dt = Math.max(now - lastT, 1) / 1000;
    if (down.size === 1) view.spinVel = clamp((dx * k) / dt, -6, 6);
    lastT = now;
  });

  const end = (e) => {
    if (!down.has(e.pointerId)) return;
    down.delete(e.pointerId);
    if (down.size === 0) {
      cv.classList.remove('dragging');
      if (moved < 3) view.spinVel = 0;   // a tap should not fling the planet
    } else {
      const c = centre();
      lastX = c.x; lastY = c.y;
      if (down.size === 2) pinch = spread();
    }
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);

  // The wheel zooms. passive:false because the page must not scroll instead.
  cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    // Normalise the three deltaMode units so a trackpad and a mouse behave.
    const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
    applyZoom(Math.exp(-clamp(px, -240, 240) * 0.0016), true);
  }, { passive: false });

  cv.addEventListener('dblclick', () => { view.zoom = 1; if (view.software) view.skyKey = ''; });
  cv.addEventListener('contextmenu', (e) => e.preventDefault());
}

let settleRounds = 0;

// "Settle" fast-forwards to equilibrium, but a slice per frame rather than in
// one blocking burst -- otherwise a stiff planet locks the interface for
// seconds at a time. It stops when nothing is moving any more, or on a second
// click, or after a generous cap.
function advanceSettle() {
  const w = sim.world;
  const before = w.diag.Tmean;
  sim.runYears(Math.max(2000, w.time * 0.08 + 2000), 2e6, 26);
  // No sample here: stepOnce() already samples on the calendar and on any
  // two-kelvin move, and one more per frame put a point every few kiloyears
  // into a history that thins itself by dropping half.
  settleRounds++;
  const quiet = Math.abs(w.diag.Tmean - before) < 0.01 && Math.abs(w.diag.imbalance) < 0.05;
  if (quiet || settleRounds > 4000) {
    endSettle();
    toast(`Settled at ${fmtTime(w.time)}`);
  }
}

// Leaving the settle -- by arriving, by giving up, or because the player hit
// the button again -- has to put the button back the way it was. Stopping used
// to return early and leave it reading "Stop" for the rest of the session.
function endSettle() {
  settling = false;
  $('#btn-settle').classList.remove('busy');
  $('#btn-settle').textContent = 'Settle';
}

let last = performance.now(), chartClock = 0, reportedError = false;

// One frame's worth of work, given how much real time has passed. Split out so
// it can be driven deterministically from a test harness as well as by rAF.
let autosaveClock = 0;
function tick(dtReal) {
  renderState.time += dtReal;
  try {
    // let a flick coast to a stop
    if (view.spinVel) {
      view.yaw += view.spinVel * dtReal;
      view.spinVel *= Math.pow(0.06, dtReal);
      if (Math.abs(view.spinVel) < 0.02) view.spinVel = 0;
    }
    if (settling && !sim.paused) advanceSettle();
    else sim.advance(dtReal);
    // A running clock is itself a change worth keeping. Kept as a separate line
    // rather than folded into the branches above, because smoketest pins that
    // guard by its exact text -- it exists because settling once ran straight
    // past a paused clock, and it caught this edit when it was folded in.
    if (!sim.paused) markDirty();
    view.render(sim.world, renderState, dtReal);

    // Autosave rides the chart clock rather than a timer of its own: it is
    // rate-limited internally, so this is just somewhere to ask, and it cannot
    // fire while the tab is in the background with rAF frozen -- which is what
    // `visibilitychange` above is for.
    autosaveClock += dtReal;
    if (autosaveClock > 1) { autosaveClock = 0; autosave(); }

    chartClock += dtReal;
    if (chartClock > 0.1) {
      chartClock = 0;
      updateReadout();
      drawHistory($('#chart-history'), sim.world, scrubMark);
      drawPhase($('#chart-phase'), sim.world);
      drawProfile($('#chart-profile'), sim.world, profileHover);
      drawWater($('#chart-water'), sim.world);
    }
  } catch (err) {
    if (!reportedError) { reportedError = true; console.error('frame failed:', err); }
  }
}

let healthClock = 0;

function frame(now) {
  // Clamped at both ends. A rAF timestamp is the start of the frame, which can
  // predate a performance.now() taken in the visibilitychange handler that just
  // fired -- and a negative delta would run the render clock backwards.
  const dtReal = Math.min(Math.max((now - last) / 1000, 0), 0.25);
  last = now;
  tick(dtReal);
  healthClock += dtReal;
  if (healthClock > 0.5) { healthClock = 0; try { checkRendererHealth(); } catch { } }
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------------------
buildSliders();
buildPresets();
buildSlots();
buildScenarios();
bindScrub();
bindProfileHover();
syncSliders();
bindControls();
buildLogUI($('#statelog'), discovered, (id) => {
  $('#state-detail').innerHTML = discovered.has(id)
    ? `<strong style="color:${STATES[id].color}">${STATES[id].name}</strong><br>${STATES[id].blurb}`
    : 'Not yet discovered — build a world that reaches this state.';
});
$('#found-count').textContent = String(discovered.size);
$('#total-count').textContent = String(Object.keys(STATES).length);
if (Object.keys(paramsFromHash()).length === 0) {
  setPresetActive('earth');
  activeBody = 'earth';       // the app opens on Earth, so it opens on Earth's map
}
syncPlay();

let started = false;
async function start() {
  if (started) return;
  started = true;

  // Try renderers in order, best first, stepping down past anything this
  // machine will not give us. A forced choice simply starts the list there.
  const wanted = rendererFromUrl();
  const order = wanted === 'software' ? ['software']
              : wanted === 'gl1' ? ['gl1', 'software']
              : ['gl2', 'gl1', 'software'];

  // Why each renderer was turned down, so a silent downgrade can be explained
  // rather than guessed at. Readable from the console as __app.rendererLog.
  rendererLog.length = 0;
  for (const kind of order) {
    const ok = await useRenderer(kind);
    if (ok && !view.failed) {
      if (activeBody) view.setBody?.(activeBody);
      if (kind !== 'gl2') {
        // Do not claim WebGL2 is missing when it was simply not asked for.
        const forced = wanted === kind;
        const why = rendererLog.length ? `  (${rendererLog[0].reason})` : '';
        toast(kind === 'software'
          ? `Software rendering — drawn on the CPU. The simulation is unaffected.${forced ? '' : why}`
          : forced
            ? 'WebGL1, as requested — the same shaders at full detail.'
            : `WebGL2 unavailable — drawing with WebGL1, at full detail.${why}`, 8000);
      }
      return;
    }
    rendererLog.push({ kind, reason: view.diagnostic || 'context refused by the browser' });
    console.warn(`renderer ${kind} unavailable: ${rendererLog[rendererLog.length - 1].reason}`);
  }

  $('#planet').insertAdjacentHTML('afterend',
    '<div style="position:absolute;inset:0;display:grid;place-items:center;color:#8e9ab5;padding:32px;text-align:center">' +
    'This browser could not draw the planet at all.<br>The simulation and charts still work.</div>');
}

// Handy from the console, and used by the browser self-test.
try { localStorage.removeItem(storeKey('renderer.v1')); } catch { }

window.__app = {
  sim, view, tick, frame, params, loadPreset, startScenario, graphicsFromUrl, useRenderer,
  rendererLog, storageScope,
  // Paste __app.diagnose() into the console to see what this machine offers.
  diagnose() {
    const probe = (kind) => {
      const c = document.createElement('canvas');
      const gl = c.getContext(kind);
      if (!gl) return { available: false };
      return {
        available: true,
        renderer: gl.getExtension('WEBGL_debug_renderer_info')
          ? gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        textureUnits: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS),
        fragUniformVectors: gl.getParameter(gl.MAX_FRAGMENT_UNIFORM_VECTORS),
        varyings: gl.getParameter(gl.MAX_VARYING_VECTORS),
        maxCubeSize: gl.getParameter(gl.MAX_CUBE_MAP_TEXTURE_SIZE),
      };
    };
    return {
      active: view.software ? 'software' : view.api,
      rejected: rendererLog,
      webgl2: probe('webgl2'),
      webgl1: probe('webgl'),
    };
  },
};

if (new URLSearchParams(location.search).has('selftest')) {
  import('./selftest.js').then((m) => m.run());
}

start();
requestAnimationFrame(frame);

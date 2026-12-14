// Fast regression checks for the review fixes, independently of the long physics suite.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let failures = 0;
for (const build of ['', 'dev/', 'altdev/', 'altdev2/']) {
  const base = new URL(`../${build}`, import.meta.url);
  const { Simulation } = await import(new URL('src/sim/clock.js', base));
  const { EARTH, PRESETS } = await import(new URL('src/game/presets.js', base));
  const { captureWorld, applyWorld } = await import(new URL('src/game/snapshot.js', base));
  const { parseSaveFile } = await import(new URL('src/game/saves.js', base));
  const { maxStep } = await import(new URL('src/physics/climate.js', base));
  const source = readFileSync(new URL('src/main.js', base), 'utf8');
  const fn = name => source.match(new RegExp(`function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
  const check = (name, test) => {
    try { test(); console.log('PASS', build || 'main', name); }
    catch (error) { failures++; console.error('FAIL', build || 'main', name, error.message); }
  };
  let sanitize = p => p;
  try { ({ sanitizeParams: sanitize } = await import(new URL('src/game/validation.js', base))); } catch {}
  check('share/reload preserves every preset setting', () => {
    for (const preset of Object.values(PRESETS)) {
      const params = { ...preset.params }, location = { hash: '', pathname: '/', search: '' };
      const history = { replaceState(a, b, url) { location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } };
      const parsed = new Function('EARTH', 'URL_BASE', 'params', 'sim', 'location', 'history', 'sanitizeParams',
        `${fn('writeHash')}\n${fn('paramsFromHash')}\nwriteHash(); return paramsFromHash();`)(
        EARTH, PRESETS.earth.params, params, { world: { params } }, location, history, sanitize);
      const back = { ...PRESETS.earth.params, ...parsed };
      for (const key of Object.keys(params)) {
        if (typeof params[key] === 'number') assert.ok(Math.abs(back[key] - params[key]) <= 1e-5 * Math.max(1e-12, Math.abs(params[key])), key);
        else assert.equal(back[key], params[key], key);
      }
    }
  });
  check('bad URL mass cannot poison the model', () => {
    for (const hash of ['#mass=nope', '#mass=0', '#mass=-1', '#mass=false', '#mass=1e999']) {
      const patch = new Function('EARTH', 'location', 'sanitizeParams', `${fn('paramsFromHash')}\nreturn paramsFromHash();`)(EARTH, { hash }, sanitize);
      const sim = new Simulation({ ...PRESETS.earth.params, ...patch });
      sim.stepOnce(0.01); assert.ok(Number.isFinite(sim.world.diag.Tmean), hash);
    }
  });
  check('malformed save and runtime fields cannot poison the model', () => {
    for (const patch of [{ params: { ...EARTH, mass: 0 } }, { T: ['bad'], time: 'bad' },
      { runtime: { insolationTarget: 'bad', insolationRate: 1 } }]) {
      const raw = { ...captureWorld(new Simulation({ ...EARTH }).world), ...patch };
      const saved = parseSaveFile(JSON.stringify(raw))[0];
      const sim = new Simulation({ ...EARTH }); applyWorld(sim, saved, { ...EARTH, ...saved.params });
      for (let i = 0; i < 3; i++) sim.stepOnce(Math.min(maxStep(sim.world), 0.1));
      assert.ok(Number.isFinite(sim.world.diag.Tmean));
    }
  });
  check('restored history begins at the restored state', () => {
    const a = new Simulation({ ...EARTH }); a.runYears(10);
    const b = new Simulation({ ...EARTH }); applyWorld(b, captureWorld(a.world));
    assert.equal(b.world.history.length, 1); assert.equal(b.world.history[0].t, 10);
    assert.equal(b.world.history[0].T, b.world.diag.Tmean);
  });
  check('valid JSON import preserves runtime objects and exact continuation', () => {
    const a=new Simulation({...EARTH}),b=new Simulation({...EARTH});a.stepOnce(.1);
    const shot=captureWorld(a.world);
    applyWorld(b,parseSaveFile(JSON.stringify(shot))[0]);
    assert.deepEqual(captureWorld(b.world),shot);
    for(let i=0;i<10;i++){a.stepOnce(.1);b.stepOnce(.1);}
    assert.deepEqual(captureWorld(b.world),captureWorld(a.world));
    const bad=parseSaveFile(JSON.stringify({params:{},coldT:Infinity}))[0];
    assert.equal(bad.coldT,undefined);
  });
  check('history records water rather than other gases', () => {
    const s = new Simulation({ ...EARTH }); s.sample(); const d = s.world.diag;
    assert.ok(Math.abs(s.world.history[0].pH2O - d.pH2O.reduce((a,b) => a+b,0) / d.pH2O.length) < 1e-12);
    assert.ok(Math.abs(s.world.history[0].alb - d.alb.reduce((a,b) => a+b,0) / d.alb.length) < 1e-12);
  });
  check('load clears scenario and save names are escaped', () => {
    assert.match(fn('restore'), /closeScenario\(\)/);
    assert.match(fn('syncSlots'), /escHtml\(s.name/);
  });
  // The 🔗 button: a link that carries the view settings as well as the world.
  // Each setting the link writes has to come back through this build's own
  // reader, or the link only looks like it works.
  const alt = build.startsWith('altdev');
  await (async () => {
    let mod;
    try { mod = await import(new URL('src/game/sharelink.js', base)); }
    catch (error) { failures++; console.error('FAIL', build || 'main', 'settings link module', error.message); return; }
    const readers = ['graphicsFromUrl', 'qualityFromUrl', 'atmosphereFromUrl', 'rendererFromUrl',
      ...(alt ? ['cloudPref', 'panSpeedPref', 'easePref', 'fastPref'] : [])];
    const read = (search) => new Function('location', 'localStorage', 'urlSetting', 'PAN_SPEEDS', 'DEFAULT_PAN_SPEED',
      `const QUALITY_KEY='q',ATMO_KEY='a',CLOUD_KEY='c',PAN_KEY='p',EASE_KEY='e',FAST_KEY='f';\n`
      + readers.map(fn).join('\n')
      + `\nreturn {${readers.map((r) => `${r}: ${r}()`).join(', ')}};`)(
      { search }, { getItem: () => null }, (k) => mod.urlSetting(k, search), [0.5, 1, 2], 1);
    const cases = [
      [{ graphics: 'procedural', quality: 'low', atmosphere: 'realistic', renderer: 'software',
         clouds: 'off', pan: 2, fast: 'on', ease: 'on' },
       { graphicsFromUrl: false, qualityFromUrl: 'low', atmosphereFromUrl: true, rendererFromUrl: 'software',
         cloudPref: false, panSpeedPref: 2, easePref: true, fastPref: true }],
      [{ graphics: 'textured', quality: 'high', atmosphere: 'stylised', renderer: 'gl1',
         clouds: 'on', pan: 0.5, fast: 'off', ease: 'off' },
       { graphicsFromUrl: true, qualityFromUrl: 'high', atmosphereFromUrl: false, rendererFromUrl: 'gl1',
         cloudPref: true, panSpeedPref: 0.5, easePref: false, fastPref: false }],
    ];
    check('settings link round-trips through the readers', () => {
      for (const [settings, want] of cases) {
        const href = mod.shareUrl('https://x.test/p/index.html?selftest&quality=high#mass=2', settings);
        const u = new URL(href);
        assert.equal(u.hash, '#mass=2', 'the world rides along');
        assert.ok(!u.searchParams.has('selftest'), 'session-only keys are dropped');
        const got = read(u.search);
        for (const r of readers) assert.equal(got[r], want[r], `${r} from ${u.search}`);
      }
    });
    check('a control keeps the address bar truthful', () => {
      const loc = { pathname: '/p/', search: '?graphics=procedural&quality=low', hash: '#mass=2' };
      const hist = { replaceState(a, b, url) { const i = url.indexOf('?'), h = url.indexOf('#');
        loc.search = i < 0 ? '' : url.slice(i, h < 0 ? undefined : h); loc.hash = h < 0 ? '' : url.slice(h); } };
      mod.followInUrl('graphics', 'textured', loc, hist);
      assert.equal(loc.search, '?graphics=textured&quality=low'); assert.equal(loc.hash, '#mass=2');
      mod.followInUrl('atmosphere', 'realistic', loc, hist);
      assert.equal(loc.search, '?graphics=textured&quality=low', 'a key the bar lacks is not added');
    });
  })();
  check('the share button is on the page and wired, and the toggles follow the URL', () => {
    const html = readFileSync(new URL('index.html', base), 'utf8');
    assert.ok(html.includes('id="btn-share"'), 'the button is in index.html');
    assert.match(source, /\$\('#btn-share'\)\.addEventListener\('click'/);
    assert.match(source, /function currentSettings\(/);
    for (const k of ['graphics', 'quality', 'atmosphere', 'renderer', ...(alt ? ['clouds', 'pan', 'fast', 'ease'] : [])]) {
      assert.match(source, new RegExp(`followInUrl\\('${k}'`), `${k} toggle follows the URL`);
      assert.match(fn('currentSettings'), new RegExp(`\\b${k}:`), `${k} is in the link`);
    }
  });
  if (alt) {
    // The clouds switch was applied to the placeholder view before start-up and
    // lost when the real renderer replaced it, so clouds-off never survived a
    // reload -- or a shared link.
    // The presets and saves fold into menus off a shelf in the panel head, so
    // the panel opens on the sliders instead of 780px of chips and slots.
    check('worlds and saves are a compact menu, not the top of the panel', () => {
      const html = readFileSync(new URL('index.html', base), 'utf8');
      const head = html.slice(html.indexOf('<header class="panel-head">'), html.indexOf('</header>'));
      assert.ok(head.includes('id="btn-worlds"') && head.includes('id="btn-saves"') && head.includes('id="shelf-world"'), 'the shelf is in the panel head');
      const worlds = html.slice(html.indexOf('id="menu-worlds"'));
      assert.ok(html.includes('id="menu-worlds"') && worlds.indexOf('id="presets"') < worlds.indexOf('</div>\n'), 'the presets live in the Worlds menu');
      const scroller = html.slice(html.indexOf('<div class="scroller">'), html.indexOf('id="menu-scrim"'));
      assert.ok(html.includes('id="menu-scrim"') && !scroller.includes('id="presets"') && !scroller.includes('id="slots"'), 'not in the scroller');
      assert.match(fn('setPresetActive'), /syncShelf\(\)/);
      assert.match(fn('setWorldName'), /syncShelf\(\)/);
      assert.match(source, /\$\('#presets'\)\.addEventListener\('click', \(\) => openMenu\(null\)\)/);
    });
    check('a new renderer takes the clouds setting', () => {
      assert.match(fn('useRenderer'), /view\.showClouds = cloudPref\(\)/);
    });
    check('reset sampling clears epochs before capturing the new world', () => {
      const hook=source.match(/sim.onSample = \(w\) => \{[\s\S]*?\n\};/)[0];
      const run=new Function('w',`let suspendCapture=false,epochs=[{id:'old'}],marks=[{t:.2}],
        restorePoints=[{}],epochCandidate={id:'old'},histZoom=2,histPan=.5;
        const renderEpochs=()=>{},renderMarks=()=>{},snapshot=()=>({epochs,marks}),RESTORE_CAP=1;
        const pushRestore=(r,s)=>r.push(s),sim={};${hook};sim.onSample(w);return {epochs,marks,restorePoints};`);
      const clean=run({history:[{}]});assert.deepEqual(clean.epochs,[]);assert.deepEqual(clean.marks,[]);
      assert.deepEqual(clean.restorePoints,[{epochs:[],marks:[]}]);
      assert.equal(run({history:[{},{}]}).epochs.length,1);
    });
    check('save preserves a sunlight transition', () => {
      const a = new Simulation({ ...EARTH, smoothInsolation: true }); a.runYears(10); a.setParams({ insolation: 1.5 });
      const b = new Simulation({ ...EARTH }); applyWorld(b, JSON.parse(JSON.stringify(captureWorld(a.world))));
      a.stepOnce(1); b.stepOnce(1); assert.equal(a.world.params.insolation, b.world.params.insolation);
    });
    check('preview does not truncate milestones or epochs', () => {
      assert.doesNotMatch(fn('applyWorldState'), /marks\.filter|truncateEpochs/);
      const scrub = fn('scrubTo'); assert.ok(scrub.indexOf('truncateEpochs') > scrub.indexOf('if (!commit)'));
    });
    check('sharing a transition toward the default keeps current sunlight', () => {
      const params = { ...PRESETS.earth.params, smoothInsolation: true, insolation: 1 };
      const location = { pathname: '/', search: '', hash: '' };
      const history = { replaceState(a,b,url) { location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } };
      const out = new Function('EARTH','URL_BASE','params','sim','location','history','sanitizeParams',
        `${fn('writeHash')}\n${fn('paramsFromHash')}\nwriteHash(); return paramsFromHash();`)(EARTH, PRESETS.earth.params,
        params, { world: { params: { ...params, insolation: 1.4 } } }, location, history, sanitize);
      assert.equal(out.insolation, 1.4);
    });
  }
}
process.exitCode = failures ? 1 : 0;

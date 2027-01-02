// Checks what the sky claims about the 5-hour window, with plain facts, no browser and no server.
// Usage: node --test tools/check-sky.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const from = html.indexOf('// ---- sky ----');
const to = html.indexOf('// ---- end sky ----', from);
assert.ok(from > 0 && to > from, 'sky block not found in ui/index.html');
const { skyCast, skyMoments, skySeats, skySlat, skyState, skyStrips, skyTone, skyContrast, firstLight, SKY_LIGHT, SKY_OVERCAST, SKY_DAWN } = new Function(
  `"use strict";${html.slice(from, to)}\nreturn { skyCast, skyMoments, skySeats, skySlat, skyState, skyStrips, skyTone, skyContrast, firstLight, SKY_LIGHT, SKY_OVERCAST, SKY_DAWN };`)();

const NOW = 1_795_018_800_000, HOUR = 3_600_000;
const START = NOW - 2 * HOUR, END = NOW + 3 * HOUR;
const plate = (extra = {}) => ({ active: true, start_ms: START, end_ms: END, used: 62, calls: 364, pct: 0.62,
  cap: { used: 100, hit_ms: START - 20 * HOUR }, rate_per_min: 0.7, eta_ms: NOW + 54 * 60_000, ...extra });
const state = (extra = {}) => skyState({ now: NOW, ready: true, blind: false, used: true, plate: plate(), codex: null, ...extra });
const codex = { pct: 12, win_min: 10080, resets_ms: NOW + 72 * HOUR, ts: NOW - HOUR };

test('Nothing is claimed before the transcripts are read or when they cannot be', () => {
  assert.equal(state({ ready: false }).kind, 'reading');
  assert.equal(state({ plate: null, blind: true, used: false }).kind, 'blind');
  assert.equal(state({ plate: null, used: false }).kind, 'first');
});

test('No open window is a new day, also right after a reset', () => {
  assert.equal(state({ plate: { active: false, cap: plate().cap } }).kind, 'closed');
  assert.equal(state({ plate: plate({ end_ms: NOW - 1 }) }).kind, 'closed', 'A window that has ended is closed before the server says so');
  assert.equal(state({ plate: { active: false, cap: null } }).kind, 'closed');
});

test('Without a known limit the sky gives the times and no height, line or night', () => {
  const sky = state({ plate: plate({ pct: null, cap: null, eta_ms: null }) });
  assert.deepEqual([sky.kind, sky.pct, sky.landing, sky.dark, sky.end], ['overcast', null, null, null, END]);
  assert.ok(skyStrips(sky, NOW).every((strip) => skyContrast('#17304a', strip) >= 4.5));
});

test('A run-out before the reset brings the night, and only then', () => {
  const dusk = state();
  assert.deepEqual([dusk.kind, dusk.dark], ['dusk', NOW + 54 * 60_000]);
  const strips = skyStrips(dusk, NOW), first = Math.ceil((dusk.dark - START) / (5 * HOUR) * 25 - 0.5);
  assert.ok(strips.slice(0, first).every((strip) => skyContrast('#ffffff', strip) < 4.5), 'light until the run-out');
  assert.ok(strips.slice(first).every((strip) => skyContrast('#ffffff', strip) >= 4.5), 'dark from the run-out to the reset');
  const day = state({ plate: plate({ eta_ms: null, rate_per_min: 0.1 }) });
  assert.deepEqual([day.kind, day.dark, Math.round(day.landing * 100)], ['day', null, 80]);
  assert.ok(skyStrips(day, NOW).every((strip) => skyContrast('#ffffff', strip) < 4.5), 'no night when the window lasts');
  assert.equal(state({ plate: plate({ eta_ms: END + 1 }) }).kind, 'day');
});

test('Without a pace nothing is forecast', () => {
  const still = state({ plate: plate({ eta_ms: null, rate_per_min: 0 }) });
  assert.deepEqual([still.kind, still.landing], ['day', null]);
  const strips = skyStrips(still, NOW);
  assert.equal(strips[12], strips[24], 'the light stays as it is');
});

test('A window that just opened is a morning, without a night', () => {
  const fresh = state({ plate: plate({ start_ms: NOW, end_ms: NOW + 5 * HOUR, pct: 0, eta_ms: null, rate_per_min: 0 }) });
  assert.deepEqual([fresh.kind, fresh.landing], ['day', null]);
  const strips = skyStrips(fresh, NOW);
  assert.ok(new Set(strips).size > 10, 'more than one color');
  assert.ok(strips.every((strip) => skyContrast('#17304a', strip) >= 4.5), 'dark words read everywhere');
});

test('Night is certain only when a limit was really hit', () => {
  const past = state({ plate: plate({ pct: 1.08, eta_ms: NOW }) });
  assert.deepEqual([past.kind, past.sure, past.dark], ['night', false, NOW]);
  const hit = NOW - HOUR;
  const here = state({ plate: plate({ pct: 1, cap: { used: 62, hit_ms: hit }, eta_ms: NOW }) });
  assert.deepEqual([here.kind, here.sure, here.dark], ['night', true, hit]);
  assert.equal(state({ plate: plate({ pct: 1, cc: { pct: 100 } }) }).sure, true);
});

test("Codex's own limit shows only when no Claude window or limit is known", () => {
  const only = state({ plate: { active: false, cap: null }, used: false, codex });
  assert.deepEqual([only.kind, only.source, only.pct, only.landing], ['day', 'codex', 0.12, null]);
  assert.equal(only.start, codex.resets_ms - 7 * 24 * HOUR);
  assert.equal(state({ plate: { active: false, cap: null }, codex: { ...codex, pct: 100 } }).kind, 'night');
  assert.equal(state({ codex }).source, undefined, 'An open Claude window always wins');
  assert.equal(state({ plate: { active: false, cap: plate().cap }, codex }).kind, 'closed');
  assert.equal(state({ plate: { active: false, cap: null }, codex: { ...codex, resets_ms: NOW - 1 } }).kind, 'closed', 'An old Codex reading is not used');
});

test('Every sky has a full set of colors, and text always gets a tone that reads', () => {
  for (let used = 0; used <= 110; used += 5) for (const minutes of [1, 20, 54, 170, null]) for (const age of [0, 0.02, 0.5, 0.97]) {
    const start = NOW - age * 5 * HOUR, end = start + 5 * HOUR;
    const eta = minutes == null ? null : NOW + minutes * 60_000;
    const strips = skyStrips(state({ plate: plate({ start_ms: start, end_ms: end, pct: used / 100, eta_ms: eta }) }), NOW);
    assert.equal(strips.length, 25);
    assert.ok(strips.every((strip) => /^#[0-9a-f]{6}$/.test(strip)), JSON.stringify([used, minutes, age, strips]));
    for (let i = 0; i < 25; i += 4) {
      const under = strips.slice(i, i + 6), tone = skyTone(under);
      if (tone !== 'cloud') for (const strip of under) assert.ok(skyContrast(tone === 'ink' ? '#17304a' : '#ffffff', strip) >= 4.5);
    }
  }
  assert.equal(skyTone(SKY_OVERCAST), 'ink');
  assert.equal(skyTone(SKY_DAWN.slice(0, 5)), 'ink', 'The title of a new day reads without a cloud');
  assert.equal(skyTone(SKY_LIGHT), 'cloud');
});

test('The welcome shows once, and never covers a control mode link', () => {
  const first = { asked: false, stored: false, demo: false, snapshot: false, hash: '' };
  assert.equal(firstLight(first), true);
  for (const later of [{ stored: true }, { demo: true }, { snapshot: true }, { hash: '#control=code' }]) assert.equal(firstLight({ ...first, ...later }), false, JSON.stringify(later));
  assert.equal(firstLight({ ...first, stored: true, demo: true, asked: true }), true);
});

test('Only a substantial crossing between light and night turns a rested slat', () => {
  assert.equal(skySlat('#ffffff', '#fafafa', Infinity), 'blend');
  assert.equal(skySlat('#ffffff', '#fcfcfc', Infinity), 'set');
  assert.equal(skySlat('#ffffff', '#ff8888', Infinity), 'blend');
  assert.equal(skySlat('#ffffff', '#202044', 599999), 'blend');
  assert.equal(skySlat('#ffffff', '#202044', 600000), 'turn');
});

const node = (id, status='live', provider='codex') => ({ id, root_id:'family a', title:'Agent '+id, provider, status, since:NOW-1000 });
const cast = (...attention) => skyCast({attention,at:NOW});
const frame = (people,forecast=state(),extra={}) => ({...people,at:NOW,forecast,...extra});
test('The hills show real lineage agents in stable order, with the same deep links', () => {
  const rows = [node('d','failed','opencode'),node('b','waiting','claudeAgent'),node('a'),node('c','live','antigravity'),node('e','live','other')];
  const people = cast(...rows,node('z','idle'),{...node('expired','failed'),since:NOW-7*HOUR},node('a'));
  assert.deepEqual(people.cast,cast(...rows.reverse()).cast);
  assert.deepEqual(people.cast.map(a=>[a.key,a.app,a.mood]),[
    ['a','codex','working'],['b','claude','waiting'],['c','gemini','working'],['d','opencode','failed'],['e','unknown','working']
  ]);
  assert.equal(people.cast[0].href,'#/agents?family=family+a&agent=a');
  assert.equal(people.cast[1].name,'Agent b');
  assert.deepEqual(cast().cast,[]);
  const full=cast(...Array.from({length:11},(_,i)=>node(String(i))));
  assert.deepEqual([full.cast.length,full.rest],[8,3]);
  assert.deepEqual(skyMoments(frame(full),frame(cast(...Array.from({length:10},(_,i)=>node(String(i+1)))))),[{kind:'finish',key:'0'}]);
});
test('Moments compare facts once, in order, across the same visible view', () => {
  const work=cast(node('a')), empty=cast(), f=state();
  const earlier=minutes=>({...f,dark:f.dark-minutes*60000});
  const night={...f,kind:'night',sure:true};
  const crowd=Array.from('abcde',id=>node(id));
  for(const [label,a,b,expected] of [
    ['first',null,frame(work),[]],
    ['first summary',frame(skyCast({at:NOW})),frame(work),[]],
    ['start',frame(empty),frame(work),['start']],
    ['finish',frame(work),frame(empty),['finish']],
    ['answer',frame(cast(node('a','waiting'))),frame(work),[]],
    ['fail',frame(work),frame(cast(node('a','failed'))),['fail']],
    ['expired failure',frame(cast(node('a','failed'))),frame(empty),[]],
    ['wait and bite',frame(work),frame(cast(node('a','waiting')),earlier(11)),['waiting','bite']],
    ['boundary',frame(work),frame(work,earlier(10)),[]],
    ['estimate',frame(work),frame(work,{...night,sure:false}),[]],
    ['out',frame(work),frame(work,night),['out']],
    ['still out',frame(work,night),frame(work,night),[]],
    ['reset',frame(work,night),frame(work,{kind:'closed'},{at:END}),['light']],
    ['four',frame(empty),frame(cast(...crowd.slice(1))),Array(4).fill('start')],
    ['five',frame(empty),frame(cast(...crowd)),[]],
    ['five with forecast',frame(empty),frame(cast(...crowd.slice(1)),night),[]],
    ['hidden',frame(work),frame(empty,f,{hidden:true}),[]],
    ['back',frame(work,f,{hidden:true}),frame(empty),[]],
    ...['theme','route','filter'].map(context=>[context,frame(work),frame(empty,f,{context}),[]]),
  ]) assert.deepEqual(skyMoments(a,b).map(e=>e.kind),expected,label);
});
test('Forecasts compare known windows even when T3 cannot supply attention', () => {
  const missing=skyCast({at:NOW}), working=cast(node('a'));
  const day=state({plate:null,codex:{...codex,pct:99}});
  const night=state({plate:null,codex:{...codex,pct:100}});
  for (const [a,b] of [[missing,missing],[missing,working],[working,missing]]) {
    assert.deepEqual(skyMoments(frame(a,day),frame(b,night)),[{kind:'out'}]);
  }
  assert.deepEqual(skyMoments(frame(missing),frame(missing,{kind:'closed'},{at:END})),[{kind:'light'}]);
  assert.deepEqual(skyMoments(frame(missing,day),frame(missing,{kind:'closed'},{at:day.end})),[{kind:'light'}]);
  for (const change of [{source:undefined},{start:START},{end:END},{pct:null,kind:'overcast'}]) {
    assert.deepEqual(skyMoments(frame(missing,{...day,...change}),frame(missing,night)),[]);
  }
  assert.deepEqual(skyMoments(frame(working,{kind:'reading'}),frame(cast(),{kind:'blind'})),[{kind:'finish',key:'a'}]);
});

// Run the visibility handler and the frame comparison up to the first layout work.
function skyFrames() {
  const block = (a,b) => html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)));
  const SKY={}, ROOM={route:{name:'now'}}, events=[];
  let resume, wall=NOW, time=0, forecast=state();
  const document={addEventListener:(_,fn)=>{ resume=fn; },documentElement:{dataset:{}},
    querySelectorAll:()=>[],fonts:{}};
  const env={SKY,ROOM,document,eventsSeen:events,WHEN:{},S:{connected:true},SHEET:{},PARAMS:new URLSearchParams(),
    $:()=>({clientWidth:390,clientHeight:236}),currentCast:()=>cast(),devicePixelRatio:1,
    Date:{now:()=>wall},performance:{now:()=>time},now:()=>wall,skyState:()=>forecast,skyMoments};
  const {draw,drain}=new Function(...Object.keys(env),`
    ${block('function skyClockJump(', 'function paperLayer(')}
    ${block('function endPreview()', 'if(DEMO)')}
    ${block('let resumeStream = null;', 'function onLive(')}
    ${block('function renderSky()', '  let [title, sub]')} return events; }
    function drawAll() { for (const e of renderSky() || []) eventsSeen.push(e.kind); }
    return {draw:drawAll,drain:fn=>{ resumeStream=fn; }};`)(...Object.values(env));
  function packet(next,correction=0) {
    time+=31000;
    wall+=31000+correction;
    forecast=next;
    draw();
  }
  return {packet,events,SKY,resume:fn=>{ drain(fn); resume(); }};
}
test('Clock jumps set a fresh baseline while small corrections allow moments', () => {
  for (const correction of [-1200000,-1999,1999,2000]) {
    const {packet,events}=skyFrames();
    const f=state();
    packet(f);
    packet({...f,dark:f.dark-1200000},correction);
    packet({...f,kind:'night',sure:true});
    assert.deepEqual(events,Math.abs(correction)<2000?['bite','out']:['out']);
  }
});
test('Only the final frame after draining hidden packets seeds the comparison', () => {
  const {packet,events,resume,SKY}=skyFrames();
  const night={...state(),kind:'night',sure:true};
  resume(()=>{ packet(state()); packet(night); });
  assert.deepEqual(events,[]);
  assert.equal(SKY.before.forecast,night);
  packet(state());
  packet(night);
  assert.deepEqual(events,['out']);
});
test('The demo fills the ridge and keeps every seat clear of the words and the sun', () => {
  const demo=JSON.parse(readFileSync(new URL('../ui/assets/demo/lineage.json', import.meta.url)));
  const {cast,rest}=skyCast({attention:demo.attention,at:demo.now});
  assert.equal(rest,1);
  for(const [W,H,bar,land] of [[1440,285,49,46],[1280,252,49,46],[768,347,49,46],[390,157,41,20],[1440,112,49,0],[390,50,0,0],[390,236,41,70],...[320,360,390,420].map(w=>[w,110,41,0])]) {
    const phone=W<600,big=H>120;
    const saying={from:0,to:W*.49,bottom:phone?bar+26:big?180:90};
    const sun={x:W*.4,y:H-land-20,r:phone?9:big?38:13};
    const seats=skySeats({W,H,bar,land,rise:big?20:9,phone,big,sun,saying,edge:W*.64},cast);
    assert.equal(seats.length,8,W+'x'+H);
    for(const [i,s] of seats.entries()) {
      assert.ok(!i || s.x-seats[i-1].x>=23.99);
      assert.ok(s.x-s.r>saying.to || s.y-s.r>saying.bottom);
      assert.ok(Math.hypot(s.x-sun.x,s.y-sun.y)>sun.r+s.r);
    }
  }
});

// Run the real draw loop at 60 Hz. Only the GPU calls are stubs.
function paper() {
  const start = html.indexOf('// ---- paper sky ----'), end = html.indexOf('// ---- end paper sky ----', start);
  assert.ok(start > to && end > start);
  const make = new Function(`${html.slice(from, to)}\n${html.slice(start, end)}\nreturn paperSky;`)();
  let turns = 0;
  const gl = new Proxy({
    getUniformLocation: (_, name) => name,
    uniform4f(name, angle, width, fixed, fourth) {
      if (name === 'a' && angle === 0 && width === 390 / 25 && !fixed && !fourth) turns++;
    },
  }, { get: (target, name) => target[name] ?? (() => true) });
  const renderer = make({ width: 390, height: 236, getContext: () => gl });
  const base = { W: 390, H: 236, big: true, phone: true, end: END, horizon: 158, land: 70,
    rise: 14, stars: [], saying: { from: 0, to: 0, bottom: 0 }, controls: [] };
  return (tick, strips, extra = {}) => {
    const scene = { ...base, strips, sun: { x: 156 + tick * .65, y: 115, r: 17 }, ...extra };
    turns = 0;
    let frames = 0, firstTurns;
    do {
      assert.ok(frames < 150, 'the sky settles');
      const moving = renderer.draw(scene, tick * 30000 + frames++ * 1000 / 60);
      firstTurns ??= turns;
      if (!moving) break;
    } while (true);
    return { frames, turns: firstTurns };
  };
}

test('An hour of quiet redraws needs one frame per tick', (t) => {
  const draw = paper();
  const quiet = state({ plate: plate({ rate_per_min: 0, eta_ms: null }) });
  let frames = 0;
  for (let k = 0; k <= 120; k++) {
    const result = draw(k, skyStrips(quiet, NOW + k * 30000));
    if (k) frames += result.frames;
  }
  t.diagnostic(`${frames} frames for 120 redraws after opening`);
  assert.equal(frames, 120);
});

test('A wobbling forecast stays quiet, an hour shift turns five strips, and reset opens again', (t) => {
  const draw = paper();
  const dusk = state();
  let turns = 0;
  for (let k = 0; k <= 120; k++) {
    const strips = skyStrips({ ...dusk, pct: .62 + k * .0008, dark: dusk.dark + Math.sin(k * 1.7) * 240000 }, NOW + k * 30000);
    const result = draw(k, strips);
    if (k) turns += result.turns;
  }
  t.diagnostic(`${turns} turns in an hour of wobble`);
  assert.ok(turns <= 4);
  const shift = paper();
  const strips = skyStrips(dusk, NOW);
  shift(0, strips, { settle: true });
  assert.equal(shift(21, skyStrips({ ...dusk, dark: dusk.dark + HOUR }, NOW)).turns, 5);
  assert.ok(shift(22, strips, { end: END + 5 * HOUR }).frames > 50);
});

test('Small moves settle on the first paint, larger moves and color blends ease', () => {
  const draw = paper();
  const strips = skyStrips(state(), NOW);
  const trail = { from: .3, dx: 70, dy: 25, long: 74 };
  assert.equal(draw(0, strips, { trail }).turns, 25);
  for (const moon of [false, true]) {
    const sun = { x: 156.2, y: moon ? 115 : 115.3, r: 17 };
    assert.equal(draw(1, strips, { moon, sun, x: .2, trail: { ...trail, dx: 70.2 } }).frames, 1);
  }
  assert.equal(draw(2, strips, { seats: [] }).frames, 1);
  const changed = strips.slice();
  changed[0] = '#ffffff';
  assert.deepEqual(draw(3, changed, {}), { frames: 37, turns: 0 });
  assert.equal(draw(4, strips, { settle: true }).frames, 1);
});

function layerFixture() {
  const start = html.indexOf('function skyClockJump('), end = html.indexOf('const dashboardPaper=',start);
  const noop = () => {};
  const host = { style:{}, dataset:{}, after:noop, toggleAttribute:noop };
  const canvas = { style:{}, addEventListener:(name,fn)=>{ listeners[name]=fn; }, setAttribute:noop, animate:()=>({cancel:noop}) };
  const listeners = {};
  const document = { hidden:false, createElement:()=>canvas, documentElement:{addEventListener:noop},
    addEventListener:(name,fn)=>{ listeners[name]=fn; } };
  let pending, tick, shown, latest, clock=0, drift=0;
  const media = {matches:false,addEventListener:noop};
  const env = { document, Date:{now:()=>NOW+clock+drift}, performance:{now:()=>clock}, $:()=>host, S:{live:{}}, DEMO:false, PARAMS:new URLSearchParams(),
    window:{requestIdleCallback:true}, requestIdleCallback:fn=>{ pending=fn; return 1; },
    paperMotion:media, fineSky:media, devicePixelRatio:1, addEventListener:noop,
    requestAnimationFrame:fn=>{ tick=fn; return 1; }, cancelAnimationFrame:()=>{ tick=null; },
    paperSky:()=>({draw:scene=>{ latest=scene; shown=scene.moment?.kind; return false; }}) };
  const layer = new Function(...Object.keys(env),html.slice(start,end)+';return paperLayer("skyPicture");')(...Object.values(env));
  const scene = () => ({ W:390,H:110,strips:skyStrips(state(),NOW),seats:[{key:'a'}],saying:{from:0,to:100},controls:[] });
  const play = () => layer(scene(),[{kind:'waiting',key:'a'},{kind:'out'}]);
  const advance = time => { clock=time; const fn=tick; tick=null; fn(time); return shown; };
  layer(scene());
  pending();
  assert.equal(shown,undefined);
  return {host,play,advance,document,listeners,layer,scene, idle:()=>tick==null,
    jump:ms=>{ drift+=ms; }, latest:()=>latest, start:()=>pending(),
    context:name=>listeners['webglcontext'+name]({target:canvas,preventDefault:noop})};
}
test('Two moments play once in sequence, a hidden tab drops the queue, and the layer sleeps', () => {
  const {play,advance,document,listeners,idle}=layerFixture();
  play();
  assert.equal(advance(0),'waiting');
  assert.equal(advance(1700),'out');
  assert.equal(advance(4200),undefined);
  assert.ok(idle());
  play();
  assert.equal(advance(5000),'waiting');
  document.hidden=true;
  listeners.visibilitychange();
  assert.ok(idle());
  document.hidden=false;
  listeners.visibilitychange();
  assert.equal(advance(5100),undefined);
  assert.ok(idle());
});

test('A jump during playback cancels the current and queued moments', () => {
  for (const ms of [-2000,2000]) {
    const {play,advance,jump,idle}=layerFixture();
    play();
    assert.equal(advance(0),'waiting');
    jump(ms);
    assert.equal(advance(16),undefined);
    assert.ok(idle());
  }
});

test('Agent links ignore pointers only while a moment is drawn', () => {
  assert.match(html,/#skyPicture\[data-moment\] ~ #skyLinks a \{ pointer-events: none; \}/);
  for (const end of ['finish','cancel','hide']) {
    const {host,play,advance,layer,scene,document,listeners}=layerFixture();
    play();
    advance(0);
    assert.equal(host.dataset.moment,'waiting');
    if (end==='finish') { advance(1700); advance(4200); }
    if (end==='cancel') layer({...scene(),replace:true});
    if (end==='hide') { document.hidden=true; listeners.visibilitychange(); }
    assert.equal(host.dataset.moment,undefined);
  }
});

test('A lost context restores the latest scene without replaying missed work', () => {
  const {layer,scene,context,start,latest,idle}=layerFixture();
  context('lost');
  const missed={kind:'start',key:'c',get from(){ assert.fail('queued while lost'); }};
  layer({...scene(),seats:[{key:'c'}]},[missed]);
  layer(scene(),[{kind:'finish',key:'c'}]);
  context('restored');
  start();
  assert.equal(latest().moment,undefined);
  assert.deepEqual(latest().seats,[{key:'a'}]);
  assert.ok(idle());
});

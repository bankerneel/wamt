// Checks what the sky claims about the 5-hour window, with plain facts, no browser and no server.
// Usage: node --test tools/check-sky.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const from = html.indexOf('// ---- sky ----');
const to = html.indexOf('// ---- end sky ----', from);
assert.ok(from > 0 && to > from, 'sky block not found in ui/index.html');
const { skyState, skyStrips, skyTone, skyContrast, firstLight, SKY_LIGHT, SKY_OVERCAST, SKY_DAWN } = new Function(
  `"use strict";${html.slice(from, to)}\nreturn { skyState, skyStrips, skyTone, skyContrast, firstLight, SKY_LIGHT, SKY_OVERCAST, SKY_DAWN };`)();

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

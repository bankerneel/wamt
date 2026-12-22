// Checks the alert rule evaluation with plain facts, no browser and no server.
// Usage: node --test tools/check-alert-rules.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const from = html.indexOf('// ---- alert rules ----');
const to = html.indexOf('// ---- end alert rules ----', from);
assert.ok(from > 0 && to > from, 'alert rules block not found in ui/index.html');
const { cleanRules, matchRules, newRuleState, stepRules } = new Function(
  `"use strict";${html.slice(from, to)}\nreturn { cleanRules, matchRules, newRuleState, stepRules };`)();

const NOW = 1_795_018_800_000;
const MIN = 60_000;
const facts = (extra = {}) => ({ now: NOW, day: 20_775, t3: true, tx: true, threads: [], failing: [], projects: [], plate: null, ...extra });
const agent = (id, extra = {}) => ({ id, title: `${id} title`, project: 'demo', updated: NOW, last_req: NOW, run: null, waiting: null, ctx: null, ...extra });
const waiting = (id, minutes) => agent(id, { waiting: { kind: 'question', since: NOW - minutes * MIN } });
const context = (id, used, extra = {}) => agent(id, { ctx: { used, max: 1000 }, ...extra });
const keys = (list) => list.map((match) => match.key);
const only = (name, n) => {
  const rules = cleanRules(null);
  for (const rule of ['wait', 'fails', 'context', 'plate']) rules[rule].on = rule === name;
  if (n !== undefined) rules[name].n = n;
  return rules;
};
// A page that has been open since before anything happened.
const opened = (rules) => {
  const state = newRuleState();
  stepRules(state, rules, facts());
  return state;
};

test('Defaults keep what Notify did, and stored rules are cleaned', () => {
  assert.deepEqual(cleanRules(null), {
    wait: { on: true, n: 0 }, fails: { on: true, n: 2 }, context: { on: true, n: 85 }, plate: { on: true, n: 80 }, budgets: [],
  });
  assert.deepEqual(cleanRules(null, [{ project: 'demo', tokens: 5e6 }]).budgets, [{ project: 'demo', tokens: 5e6 }]);
  const cleaned = cleanRules({
    wait: { on: false, n: 99_999 }, fails: { n: 1 }, context: { on: true, n: '90' }, plate: 'x', other: { on: true, n: 1 },
    budgets: [{ project: 'a', tokens: 1 }, { project: 'a', tokens: 9e6 }, { project: '', tokens: 9e6 }, { project: 'b', tokens: -1 }, { project: 'c', tokens: 1e15 }, null, { tokens: 1e6 }],
  }, [{ project: 'demo', tokens: 5e6 }]);
  assert.deepEqual(cleaned, {
    wait: { on: false, n: 1440 }, fails: { on: true, n: 2 }, context: { on: true, n: 85 }, plate: { on: true, n: 80 },
    budgets: [{ project: 'a', tokens: 1e5 }, { project: 'c', tokens: 1e12 }],
  });
  assert.deepEqual(cleanRules({ budgets: 'x' }, [{ project: 'demo', tokens: 5e6 }]).budgets, [], 'A saved set never regains the sample budget');
  for (const junk of [[], 7, 'x', true]) assert.equal(cleanRules(junk).wait.n, 0);
});

test('A wait matches from its limit on, and right away at 0', () => {
  const threads = [waiting('nine', 9), waiting('ten', 10), agent('idle'), agent('run-wait', { run: { status: 'waiting', step: { since: NOW - 11 * MIN } } }),
    agent('undated', { waiting: { kind: 'question', since: 0 } })];
  assert.deepEqual(matchRules(only('wait', 10), facts({ threads })).map((m) => m.agent), ['ten', 'run-wait']);
  assert.deepEqual(matchRules(only('wait', 0), facts({ threads })).map((m) => m.agent), ['nine', 'ten', 'run-wait', 'undated']);
  const off = only('wait');
  off.wait.on = false;
  assert.deepEqual(matchRules(off, facts({ threads })), []);
});

test('A wait alerts once when it passes its limit, and a new wait alerts again', () => {
  const rules = only('wait', 10);
  const state = opened(rules);
  const at = (minutes, since) => stepRules(state, rules, facts({ now: NOW + minutes * MIN, threads: [agent('a', { waiting: { since } })] }));
  assert.deepEqual(at(9, NOW).news, []);
  assert.deepEqual(keys(at(10, NOW).news), [`wait:a:${NOW}`]);
  assert.deepEqual(at(11, NOW).news, []);
  assert.equal(at(12, NOW).matches.length, 1, 'It still shows');
  assert.deepEqual(at(25, NOW + 20 * MIN).matches, [], 'The next request starts its own clock');
  assert.equal(at(30, NOW + 20 * MIN).news.length, 1);
});

test('Failures in a row alert once per streak, at the chosen count', () => {
  const failing = (n, first) => [{ thread: 'a', title: 'a title', project: 'demo', n, first, last: NOW }];
  const two = only('fails', 2);
  const state = opened(two);
  assert.deepEqual(keys(stepRules(state, two, facts({ failing: failing(2, 5) })).news), ['fails:a:5']);
  assert.deepEqual(stepRules(state, two, facts({ failing: failing(3, 5) })).news, [], 'A third failure is the same streak');
  assert.deepEqual(stepRules(state, two, facts()).matches, [], 'A retry clears it');
  assert.deepEqual(stepRules(state, two, facts({ failing: failing(4, 5) })).news, [], 'A failed retry is still the same streak');
  assert.equal(stepRules(state, two, facts({ failing: failing(2, 9) })).news.length, 1, 'A finished run in between makes a new streak');
  assert.deepEqual(matchRules(only('fails', 3), facts({ failing: failing(2, 5) })), []);
  assert.equal(matchRules(only('fails', 3), facts({ failing: failing(3, 5) })).length, 1);
});

test('A context alerts at its limit and again only after it has emptied', () => {
  const rules = only('context', 85);
  const state = opened(rules);
  const at = (used, extra) => stepRules(state, rules, facts({ threads: [context('a', used, extra)] }));
  assert.deepEqual(at(849).matches, []);
  assert.deepEqual(keys(at(850).news), ['ctx:a']);
  assert.deepEqual(at(840).matches, []);
  assert.deepEqual(at(900).news, [], 'Hovering around the limit is one event');
  assert.deepEqual(at(700).cleared, [], 'Exactly 15 points below is not enough');
  assert.deepEqual(at(699).cleared, ['ctx:a']);
  assert.equal(at(860).news.length, 1);
  assert.deepEqual(matchRules(rules, facts({ threads: [agent('none'), context('zero', 0), agent('unknown', { ctx: { used: 5, max: 0 } })] })), []);
});

test('A full context counts while the agent works, waits or just stopped', () => {
  const old = { updated: NOW - 61 * MIN, last_req: NOW - 61 * MIN };
  const threads = [context('stopped', 900, { updated: NOW - 59 * MIN, last_req: 0 }), context('old', 900, old),
    context('working', 900, { ...old, run: { status: 'running' } }), context('waits', 900, { ...old, waiting: { since: NOW } })];
  assert.deepEqual(matchRules(only('context'), facts({ threads })).map((m) => m.agent), ['stopped', 'working', 'waits']);
});

test('The plate alerts once per 5-hour window, also when its start is corrected', () => {
  const rules = only('plate', 80);
  const state = opened(rules);
  const at = (pct, start) => stepRules(state, rules, facts({ plate: { pct, start, end: start + 300 * MIN } }));
  assert.deepEqual(at(0.799, NOW).matches, []);
  assert.deepEqual(keys(at(0.8, NOW).news), [`plate:${NOW}`]);
  const moved = at(0.9, NOW + 7 * MIN);
  assert.deepEqual([moved.news, keys(moved.matches)], [[], [`plate:${NOW}`]], 'A corrected start keeps the event and its key');
  assert.deepEqual(at(0.79, NOW).news, []);
  assert.deepEqual(at(0.81, NOW).news, [], 'A recalibration around the limit is one event');
  assert.equal(at(0.85, NOW + 300 * MIN).news.length, 1, 'The next window is a new event');
  assert.deepEqual(at(0.01, NOW + 400 * MIN).matches, []);
  assert.equal(at(0.85, NOW + 400 * MIN).news.length, 1, 'So is one that opened early');
});

test('A budget alerts once per project and day', () => {
  const rules = { ...only('none'), budgets: [{ project: 'demo', tokens: 1e6 }, { project: 'quiet', tokens: 1e6 }] };
  const state = opened(rules);
  const at = (tokens, day = 1) => stepRules(state, rules, facts({ day, projects: [{ name: 'demo', tokens }, { name: 'other', tokens: 9e9 }] }));
  assert.deepEqual(at(1e6).matches, [], 'Using all of it is not over it');
  const { news } = at(1e6 + 1);
  assert.deepEqual(news.map(({ key, value, limit }) => [key, value, limit]), [['budget:demo:1', 1e6 + 1, 1e6]]);
  assert.deepEqual(at(2e6).news, []);
  assert.deepEqual(at(0, 2).matches, []);
  assert.equal(at(3e6, 2).news.length, 1);
});

test('What holds when a source is first read is not news, per source', () => {
  const rules = cleanRules({ budgets: [{ project: 'demo', tokens: 1e6 }] });
  const state = newRuleState();
  const all = { threads: [waiting('a', 5), context('b', 990)], projects: [{ name: 'demo', tokens: 5e6 }], plate: { pct: 0.9, start: 1, end: NOW * 2 } };
  const step = (extra) => stepRules(state, rules, facts({ ...all, ...extra }));
  assert.deepEqual(step({ tx: false }).news, []);
  assert.deepEqual(step({ tx: false }).matches.map((m) => m.rule), ['wait', 'context'], 'Half-read transcripts are not judged');
  const first = step({});
  assert.deepEqual([first.news, first.matches.length], [[], 4], 'Transcripts read for the first time are not news');
  assert.deepEqual(step({ t3: false }).matches.map((m) => m.rule), ['plate', 'budget'], 'An unreadable T3 is not judged');
  assert.deepEqual(step({}).news, [], 'Nor is it news when T3 comes back');
  assert.equal(step({ threads: [...all.threads, waiting('c', 0)] }).news.length, 1);
});

test('A muted event counts as told', () => {
  const rules = only('wait', 0);
  const state = opened(rules);
  const threads = [waiting('a', 1), waiting('b', 1)];
  assert.deepEqual(stepRules(state, rules, facts({ threads }), (match) => match.agent === 'a').news.map((m) => m.agent), ['b']);
  assert.deepEqual(stepRules(state, rules, facts({ threads })).news, []);
});

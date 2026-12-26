// Checks the control dialog rules without a browser or server.
// Usage: node --test tools/check-control-mode.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const from = html.indexOf('// control-pure-start');
const to = html.indexOf('// control-pure-end', from);
assert.ok(from > 0 && to > from, 'control mode pure block not found in ui/index.html');
const { attentionKind, visibleText, controlView, controlStep, controlError, CONTROL_RESULTS } = new Function(
  `"use strict";${html.slice(from, to)}\nreturn { attentionKind, visibleText, controlView, controlStep, controlError, CONTROL_RESULTS };`)();

const agent = { title: 'Release check', project: 'infra' };
const stop = { ticket: 'demo-stop', action: 'stop', agent, helpers: 0, since: null };
const approval = {
  ticket: 'demo-approval', action: 'approval', agent, kind: 'command', since: 123,
  text: 'npm test', reason: 'Check before publishing.', app: 'Terminal', warning: 'Writes a test report.',
  can_allow: true, why_not: null,
};
const launch = { ticket: 'demo-launch', action: 'launch', project: { id: 'infra', title: 'infra' }, model: 'Demo model' };

test('T3 approvals, questions and errors get their own attention kind', () => {
  for (const waiting_kind of ['approval', 'command', 'file-change', 'file-read', 'mcp-elicitation', 'permission']) {
    assert.equal(attentionKind({ status: 'waiting', waiting_kind }), 'approval', waiting_kind);
  }
  assert.equal(attentionKind({ status: 'waiting', waiting_kind: 'user_input' }), 'question');
  assert.equal(attentionKind({ status: 'waiting', waiting_kind: null }), 'waiting');
  assert.equal(attentionKind({ status: 'failed', waiting_kind: 'command' }), 'error');
});

test('Invisible characters become code points while readable characters, newline and tab stay', () => {
  const readable = '<script> & café 你好 🙂\n\t';
  assert.equal(visibleText(readable), readable);
  assert.equal(visibleText(null), '');
  for (const point of [
    0x0, 0xd, 0x1f, 0x7f, 0x9f, 0xa0, 0xad, 0x34f, 0x61c, 0x115f, 0x180e,
    0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c,
    0x202d, 0x202e, 0x2060, 0x2066, 0x2067, 0x2068, 0x2069, 0x2800, 0xfe0f, 0xfeff,
    0xe0001, 0xe0020,
  ]) {
    assert.equal(visibleText(String.fromCodePoint(point)), `[U+${point.toString(16).toUpperCase().padStart(4, '0')}]`);
  }
});

test('Stop describes the right agent and names how many helpers will stop', () => {
  const view = controlView('stop', stop);
  assert.deepEqual(view, {
    title: 'Stop this agent?', lines: ['Release check', 'infra'], boxes: [],
    decisions: ['stop'], since: null, note: 'Its conversation is kept. Send it a message in T3 to carry on.',
  });
  assert.equal(controlView('stop', { ...stop, helpers: 1 }).lines.at(-1), '1 helper will stop too.');
  assert.equal(controlView('stop', { ...stop, helpers: 2 }).lines.at(-1), '2 helpers will stop too.');
});

test('Approvals show all supplied details and label every supported kind', () => {
  const kinds = {
    command: 'Run a command', 'file-change': 'Change files', 'file-read': 'Read files',
    'mcp-elicitation': 'Use a tool', permission: 'Extra access',
  };
  for (const [kind, label] of Object.entries(kinds)) {
    const view = controlView('approval', { ...approval, kind });
    assert.equal(view.title, 'Allow this once?');
    assert.deepEqual(view.lines, ['Release check', 'infra', label]);
    assert.deepEqual(view.decisions, ['accept', 'decline']);
    assert.equal(view.since, 123);
    assert.equal(view.note, 'This allows one request. To always allow it, use T3.');
  }
  const hostile = '<img src=x>\u202E';
  const view = controlView('approval', {
    ...approval, agent: { title: hostile, project: hostile }, app: hostile, reason: hostile, warning: hostile, text: hostile,
  });
  const visible = '<img src=x>[U+202E]';
  assert.deepEqual(view.lines.slice(0, 2), [visible, visible]);
  assert.deepEqual(view.boxes, ['App', 'Reason', 'Warning', 'Request'].map((label) => ({ label, text: visible })));
});

test('Restricted approvals can only be denied from the dialog', () => {
  const restrictions = {
    missing: 'T3 gave no details for this request, so it can only be allowed in T3.',
    too_long: 'This request is too long to show in full here, so it can only be allowed in T3.',
    unsupported: 'This request can only be allowed in T3.',
  };
  for (const [why_not, message] of Object.entries(restrictions)) {
    const view = controlView('approval', { ...approval, can_allow: false, why_not, text: null });
    assert.deepEqual(view.decisions, ['decline']);
    assert.equal(view.restriction, message);
    assert.ok(!view.boxes.some(({ label }) => label === 'Request'));
  }
  for (const changed of [{ kind: 'unknown' }, { why_not: 'missing' }, { can_allow: 'true' }]) {
    assert.deepEqual(controlView('approval', { ...approval, ...changed }).decisions, ['decline']);
  }
});

test('Task preview shows the prepared project and model and displays the submitted text', () => {
  const view = controlView('launch', launch, '  First\nThen\tcheck\u2066');
  assert.equal(view.title, 'Start a task in T3?');
  assert.deepEqual(view.lines, ['Project: infra', 'Model: Demo model', 'Place: the project folder']);
  assert.deepEqual(view.boxes, [{ label: 'What should the agent do?', text: '  First\nThen\tcheck[U+2066]' }]);
  assert.deepEqual(view.decisions, ['start']);
  assert.equal(view.note, 'Supervised: it asks before it runs commands or changes files.');
  assert.equal(controlView('launch', { ...launch, worktree: true }).lines.at(-1), 'Place: a worktree of its own');
  assert.equal(controlView('launch', { ...launch, model: null }), null);
  assert.equal(controlView('launch', { ...launch, ticket: '' }), null);
  assert.equal(controlView('approval', stop), null);
});

test('A confirmation must wait 600 ms and a decision can be sent only once', () => {
  const view = controlView('approval', { ...approval, can_allow: false, why_not: 'missing' });
  const loading = { phase: 'loading' };
  const review = controlStep(loading, { type: 'review', view }, 100);
  assert.equal(controlStep(review, { type: 'send', decision: 'decline' }, 699), review);
  assert.equal(controlStep(review, { type: 'send', decision: 'accept' }, 700), review);
  const sending = controlStep(review, { type: 'send', decision: 'decline' }, 700);
  assert.equal(sending.phase, 'sending');
  assert.equal(controlStep(sending, { type: 'cancel' }).phase, 'sending');
  assert.equal(controlStep(sending, { type: 'send', decision: 'decline' }, 701), sending);
  const result = controlStep(sending, { type: 'result', message: CONTROL_RESULTS.decline });
  assert.deepEqual(result, { phase: 'result', message: 'Denied. T3 has your answer.' });
  assert.equal(controlStep(result, { type: 'send', decision: 'decline' }, 702), result);
  assert.equal(controlStep(result, { type: 'cancel' }).phase, 'closed');
});

test('Cancel can close a pending prepare, and going Back requires a fresh review', () => {
  const view = controlView('launch', launch, 'Check the release');
  const edit = controlStep({ phase: 'loading' }, { type: 'edit' });
  const loading = controlStep(edit, { type: 'load' });
  const closed = controlStep(loading, { type: 'cancel' });
  assert.equal(controlStep(closed, { type: 'review', view }, 100), closed);
  const review = controlStep(loading, { type: 'review', view }, 100);
  assert.equal(controlStep(review, { type: 'cancel' }).phase, 'closed');
  const back = controlStep(review, { type: 'edit' });
  assert.equal(back.phase, 'edit');
  assert.equal(controlStep(back, { type: 'send', decision: 'start' }, 700), back);
  const again = controlStep(controlStep(back, { type: 'load' }), { type: 'review', view }, 700);
  assert.equal(controlStep(again, { type: 'send', decision: 'start' }, 1299), again);
  assert.equal(controlStep(again, { type: 'send', decision: 'start' }, 1300).phase, 'sending');
});

test('Errors distinguish stale requests, unavailable control and an uncertain send', () => {
  assert.equal(controlError('expired'), 'This took too long, so nothing was sent. Open it again.');
  assert.equal(controlError('used'), 'This was already sent once. Nothing was sent again.');
  assert.equal(controlError('changed'), 'This changed since you opened it, so nothing was sent. Review it again.');
  assert.equal(controlError('locked'), 'Control mode is off for this browser. Run wamt control link to turn it on.');
  assert.equal(controlError('off'), controlError('locked'));
  assert.equal(controlError('constructor'), 'Something went wrong. Nothing was sent.');
  assert.equal(controlError('bad_request'), controlError('constructor'));
  assert.equal(controlError(null, true), 'WAMT is not answering. Nothing was sent.');
  assert.equal(controlError(null, true, true), 'T3 did not answer. Check in T3 whether it went through.');
});

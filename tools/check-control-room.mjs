#!/usr/bin/env node
// Node 22+ and Edge. Run against an already-started WAMT on 127.0.0.1:17317.
// The old lineage plate filter, fold/open and card/map jump checks are retired
// with that UI. Keep the feed filter and horizontal layout coverage.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const origin = 'http://127.0.0.1:17317';
const lineagePath = '/assets/demo/lineage.json';
const sizes = [[1440, 900], [1280, 800], [390, 844]];
const pages = { now: '#nowPage', agents: '#agentsPage', spend: '#spendPage' };
const agentRows = '#agentList [data-agent-row]';
const viewButton = (view) => `[data-agent-view="${view}"]`;
const nav = (route) => `.room-nav a[href="#/${route}"]`;
const report = { checks: [], clicks: [], metrics: [], screenshots: [] };
const round = (value) => Math.round(value * 10) / 10;

function edgePath() {
  const standardPaths = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
    .filter(Boolean).map((root) => join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  return process.env.EDGE_PATH || standardPaths.find(existsSync) || 'msedge';
}

async function until(probe, description, timeout = 10_000) {
  const deadline = performance.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await delay(25);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.sequence = 0;
    this.pending = new Map();
    this.events = new Map();
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      const request = this.pending.get(message.id);
      if (request) {
        if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
        else request.resolve(message.result);
      }
      const listener = this.events.get(message.method);
      if (listener) listener(message.params);
    });
    socket.addEventListener('close', () => {
      for (const request of this.pending.values()) request.reject(new Error('Edge CDP disconnected'));
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    try {
      await until(() => socket.readyState !== WebSocket.CONNECTING, 'Edge CDP socket', 5000);
      assert.equal(socket.readyState, WebSocket.OPEN, 'Could not open Edge CDP socket');
      return new Cdp(socket);
    } catch (error) {
      socket.close();
      throw error;
    }
  }

  async send(method, params = {}) {
    const id = ++this.sequence;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for CDP ${method}`)), 15_000);
        this.pending.set(id, { method, resolve, reject });
        this.socket.send(JSON.stringify({ id, method, params }));
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }
}

function syntheticLineage(demo) {
  const count = 2000;
  const name = (index) => `Synthetic agent ${String(index).padStart(4, '0')}`;
  const id = (index) => `thread:check-control-room:agent-${index}`;
  const tree = { ...demo.tree, id: id(0), thread: id(0), title: name(0), kids: [] };
  const groups = 40;
  for (let index = 1; index < count; index++) {
    const parent = index <= groups ? tree : tree.kids[(index - groups - 1) % groups];
    const live = index % 2 === 0;
    parent.kids.push({
      ...demo.tree, id: id(index), thread: id(index), title: name(index), edge: 'lineage',
      rel: null, own: 1000, subtree: 1000, turns: 1, status: live ? 'live' : 'done',
      doing: live ? 'Read' : 'done', last_activity: demo.now - index * 1000, kids: [],
      segs: [{ a: demo.now - index * 1000 - 5000, b: demo.now - index * 1000, k: live ? 'live' : 'run' }],
    });
  }
  for (const child of tree.kids) child.subtree += child.kids.length * 1000;
  tree.own = 1000;
  tree.subtree = count * 1000;
  const totals = { agents: count, tokens: tree.subtree, live: count / 2, waiting: 0, failed: 0 };
  return {
    ...demo, root_id: tree.id, tree, totals, families: [], attention: [],
    roots: [{ ...demo.roots[0], id: tree.id, title: tree.title, agents: count, tokens: totals.tokens }],
    providers: [{ provider: tree.provider, instance: tree.instance, agents: count, tokens: totals.tokens }],
  };
}

async function run(cdp, outputDir) {
  const send = cdp.send.bind(cdp);
  let fixture;
  let lineageMiss;
  let intercepted = 0;
  let interceptionError;
  let context = '';

  cdp.events.set('Fetch.requestPaused', ({ requestId, request }) => {
    const url = new URL(request.url);
    if (url.origin === origin && url.pathname === '/api/lineage' && url.searchParams.get('root') === lineageMiss?.root) {
      const body = lineageMiss.body;
      void send('Fetch.fulfillRequest', {
        requestId, responseCode: body ? 200 : 404,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from(body || '{}').toString('base64'),
      }).catch((error) => { interceptionError = error; });
    } else if (url.origin === origin && url.pathname === lineagePath && fixture) {
      intercepted++;
      void send('Fetch.fulfillRequest', {
        requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: fixture,
      }).catch((error) => { interceptionError = error; });
    } else {
      void send('Fetch.continueRequest', { requestId }).catch((error) => { interceptionError = error; });
    }
  });
  await send('Page.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Fetch.enable', { patterns: [{ urlPattern: `${origin}${lineagePath}*` }, { urlPattern: `${origin}/api/lineage?root=*` }] });
  await send('Browser.setPermission', { permission: { name: 'notifications' }, setting: 'granted', origin });

  async function evaluate(expression) {
    if (interceptionError) throw interceptionError;
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }

  const dom = (fn, ...args) => evaluate(`(() => {
    const q = (selector) => document.querySelector(selector);
    const all = (selector) => [...document.querySelectorAll(selector)];
    const visible = (el) => !!el && el.getClientRects().length > 0
      && getComputedStyle(el).visibility === 'visible';
    return (${fn})(...${JSON.stringify(args)});
  })()`);
  const visible = (selector) => dom((sel) => visible(q(sel)), selector);
  const attr = (selector, attribute) => dom((sel, name) => q(sel)?.getAttribute(name), selector, attribute);
  const count = (selector) => dom((sel) => all(sel).filter(visible).length, selector);
  const value = (selector) => dom((sel) => q(sel)?.value, selector);
  const text = (selector) => dom((sel) => q(sel)?.textContent?.trim(), selector);
  const html = (selector) => dom((sel) => q(sel)?.innerHTML, selector);
  const waitVisible = (selector) => until(() => visible(selector), selector);
  const frames = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');

  async function check(name, action) {
    context = name;
    try {
      await action();
      report.checks.push({ name, pass: true });
      console.log(`PASS ${name}`);
    } catch (error) {
      report.checks.push({ name, pass: false, error: error.message });
      console.error(`FAIL ${name}: ${error.message}`);
    }
  }

  async function size(width, height) {
    await send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: width < 600,
    });
  }

  async function routeIs(route) {
    await until(() => dom((expected, selectors) => {
      const active = Object.entries(selectors).filter(([, sel]) => visible(q(sel)));
      return active.length === 1 && active[0][0] === expected;
    }, route, pages), `only the ${route} page to be visible`);
  }

  async function load(mode, route = '', theme = 'dark', query = {}) {
    const params = new URLSearchParams([[mode === 'real' ? 'snapshot' : 'demo', ''], ['theme', theme]]);
    for (const [name, val] of Object.entries(query)) params.set(name, val);
    const url = `${origin}/?${params}${route ? `#/${route}` : ''}`;
    // Force a new document so that a direct route cannot pass as hash navigation.
    await send('Page.navigate', { url: 'about:blank' });
    const navigation = await send('Page.navigate', { url });
    assert.ok(!navigation.errorText, navigation.errorText);
    await until(async () => {
      try {
        return await evaluate(`location.origin === ${JSON.stringify(origin)} && document.readyState === 'complete'`);
      } catch (error) {
        if (!/context|navigation/i.test(error.message)) throw error;
        return false;
      }
    }, `the ${mode} document to load`);
    await routeIs(route.split('?')[0] || 'now');
    await until(async () => (await text('#topTokens b')) !== '-', 'dashboard totals');
    if (!route || route === 'now') {
      await until(async () => (await text('#attentionEmpty')) !== 'Checking for requests', 'Now data');
    }
    assert.equal(await attr('html', 'data-theme'), theme);
    await frames();
  }

  async function watchAgentRender() {
    await evaluate(`(() => {
      const sync = syncAgents, index = indexFamily;
      window.agentRenderSamples = [];
      let indexMs = 0;
      indexFamily = (data) => {
        const start = performance.now();
        index(data);
        indexMs = performance.now() - start;
      };
      syncAgents = (...args) => {
        const start = performance.now();
        sync(...args);
        if (ROOM.route.name === 'agents' && ROOM.items.length) {
          agentRenderSamples.push({ms: indexMs + performance.now() - start, items: ROOM.items.length});
          indexMs = 0;
        }
      };
    })()`);
  }

  async function scrollState(target) {
    return dom((selector) => {
      const offsets = { window: scrollY };
      for (const id of ['agentList', 'agentDetail', 'drillBody']) {
        const el = document.getElementById(id);
        if (el) offsets[id] = el.scrollTop;
      }
      const scrollers = [];
      for (let el = q(selector)?.parentElement; el && el !== document.body; el = el.parentElement) {
        if (el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) {
          scrollers.push(el.scrollTop);
        }
      }
      offsets.targetAncestors = scrollers;
      return offsets;
    }, target);
  }

  async function click(target, changed, description, { afterInput, yFraction = 0.5 } = {}) {
    await waitVisible(target);
    const initial = await scrollState(target);
    await dom((selector, fraction) => {
      const el = q(selector);
      const { left, top, width, height } = el.getBoundingClientRect();
      const x = left + width / 2;
      const y = top + height * fraction;
      if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      }
    }, target, yFraction);
    await frames();
    const before = await scrollState(target);
    const point = await dom((selector, fraction) => {
      const el = q(selector);
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height * fraction;
      const hit = document.elementFromPoint(x, y);
      return {
        x, y, hit: !!hit && (hit === el || el.contains(hit)),
        hitElement: hit && (hit.id ? `#${hit.id}` : hit.tagName),
      };
    }, target, yFraction);
    const entry = { check: context, target, ...point, expectedChange: description, initial, before };
    report.clicks.push(entry);
    assert.ok(point.hit, `${target} is covered at (${round(point.x)}, ${round(point.y)}) by ${point.hitElement}`);
    const stamp = await evaluate('performance.now()');
    const { x, y } = point;
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
    if (afterInput) await afterInput();
    await until(changed, description);
    await frames();
    entry.renderMs = round(await evaluate('performance.now()') - stamp);
    entry.after = await scrollState(target);
    entry.setupScrollDelta = entry.before.window - entry.initial.window;
    entry.clickScrollDelta = entry.after.window - entry.before.window;
    entry.panelClickScrollDelta = Object.fromEntries(['agentList', 'agentDetail', 'drillBody']
      .filter((id) => id in entry.before && id in entry.after)
      .map((id) => [id, entry.after[id] - entry.before[id]]));
  }

  async function openRoute(route, ready = async () => {}) {
    await click(nav(route), async () => (await evaluate('location.hash')) === `#/${route}` &&
      await visible(pages[route]), `${route} route and page`, { afterInput: ready });
    await routeIs(route);
  }

  async function chooseTiny(tinyId) {
    const select = '#agentFamily';
    const before = await value(select);
    assert.ok(before && before !== tinyId, 'Expected the main family to be selected first');
    const last = await dom((sel) => [...q(sel).options].filter((o) => !o.disabled && o.value).at(-1)?.value, select);
    assert.equal(last, tinyId, 'The second demo family should be the last enabled option');
    const list = await html('#agentList');
    await click(select, async () => (await value(select)) === tinyId && (await html('#agentList')) !== list,
      'second demo family selection and list change', {
        afterInput: async () => {
          await key('Escape', 27);
          assert.equal(await dom(() => document.activeElement.id), 'agentFamily');
          await key('End', 35);
        },
      });
  }

  async function key(key, windowsVirtualKeyCode, modifiers = 0) {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key, windowsVirtualKeyCode, modifiers });
    }
  }

  async function search(query, matches) {
    const selector = '#agentSearch';
    const input = async () => {
      await key('a', 65, 2);
      if (query) await send('Input.insertText', { text: query });
      else await key('Backspace', 8);
    };
    if (await dom((sel) => document.activeElement === q(sel), selector)) await input();
    else await click(selector, async () => (await value(selector)) === query && await matches(),
      'agent search input and filtered list', { afterInput: input });
    await until(async () => (await value(selector)) === query && await matches(), 'agent search result');
  }

  async function switchView(view) {
    const target = viewButton(view);
    if ((await attr(target, 'aria-pressed')) === 'true') return;
    const previous = await html('#agentList');
    await click(target, async () => {
      const selected = (await attr(target, 'aria-pressed')) === 'true' ||
        (await attr(target, 'aria-selected')) === 'true';
      return selected && (await html('#agentList')) !== previous;
    }, `${view} view selection and agent list change`);
  }

  async function openAgent() {
    const unselected = `${agentRows}:not([aria-selected="true"])`;
    const active = `${unselected}:not([data-ancestor])`;
    const target = await visible(active) ? active : unselected;
    const previous = await html('#agentDetail');
    await click(target, async () => await visible('#agentSelectedTitle') &&
      (await html('#agentDetail')) !== previous, 'selected agent detail');
    const selection = report.clicks.at(-1);
    assert.equal(selection.clickScrollDelta, 0, 'Agent selection must keep document scroll unchanged');
    return selection;
  }

  async function closeAgent() {
    await click('#closeAgent', async () => !(await visible('#closeAgent')), 'agent detail dismissal');
  }

  async function metric(mode, viewport, view, route, clickEntry, inputAgents = null) {
    const [width, height] = viewport;
    const data = await dom((selector, rowsSelector, routeName) => {
      const page = q(selector);
      const root = document.scrollingElement;
      const sections = [...page.children].filter(visible);
      const left = Math.min(...sections.map((el) => el.getBoundingClientRect().left));
      const right = Math.max(...sections.map((el) => el.getBoundingClientRect().right));
      const candidates = [
        [selector, page], ['#agentList', q('#agentList')], ['#agentDetail', q('#agentDetail')],
        ...all('#roomRail .room-projects, #spendPage .tablewrap, #spendPage .when-scroll').map((el, index) =>
          [`scroll region ${index}`, el]),
      ];
      const overflow = Object.fromEntries(candidates.filter(([, el]) => visible(el)).map(([name, el]) =>
        [name, Math.max(0, el.scrollWidth - el.clientWidth)]));
      const rows = all(routeName === 'agents' ? rowsSelector : routeName === 'now' ?
        '.work-path, #attentionTickets .attention-ticket, #feed > *' : '#ledger tbody tr').filter(visible);
      return {
        viewportWidth: innerWidth, viewportHeight: innerHeight, documentHeight: root.scrollHeight,
        documentOverflowPx: Math.max(0, root.scrollWidth - root.clientWidth),
        pageWidthPx: page.getBoundingClientRect().width,
        contentWidthPx: sections.length ? right - left : page.getBoundingClientRect().width,
        renderedCount: rows.length, runningAgents: Number(q('#topWorking b')?.textContent),
        familyAgents: routeName === 'agents' ? ROOM.family?.totals.agents : null, overflow, scrollY,
      };
    }, pages[route], agentRows, route);
    const { overflow, ...rest } = data;
    const entry = {
      mode, viewport: `${width}x${height}`, view, inputAgents,
      ...rest, contentWidthPct: round(100 * data.contentWidthPx / width),
      renderMs: clickEntry?.renderMs ?? round(await evaluate('performance.now()')),
      setupScrollDelta: clickEntry?.setupScrollDelta ?? null,
      clickScrollDelta: clickEntry?.clickScrollDelta ?? null,
      clickTarget: clickEntry?.target ?? null,
      overflow,
    };
    report.metrics.push(entry);
    assert.equal(data.viewportWidth, width, 'CSS viewport width');
    assert.equal(data.viewportHeight, height, 'CSS viewport height');
    assert.ok(data.documentOverflowPx <= 1, `document overflows by ${data.documentOverflowPx}px`);
    if (route === 'agents' || (route === 'now' && width === 1440 && data.runningAgents <= 10)) {
      assert.equal(data.documentHeight, height, `${view} fits the viewport`);
    }
    for (const [selector, pixels] of Object.entries(overflow)) {
      assert.ok(pixels <= 1, `${selector} overflows by ${pixels}px`);
    }
  }

  async function screenshot(name, viewport, { route = '', view, detail, theme = 'dark' } = {}) {
    await size(...viewport);
    await load('real', route, theme);
    if (route === 'agents') await agentsReady('real');
    if (route === 'spend') await spendReady();
    if (view) await switchView(view);
    if ((detail || route === 'agents') && await count(agentRows)) await openAgent();
    else await evaluate('window.scrollTo({ top: 0, behavior: "instant" })');
    await evaluate('document.fonts.ready.then(() => true)');
    await frames();
    const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const png = Buffer.from(data, 'base64');
    assert.equal(png.readUInt32BE(16), viewport[0], 'PNG width');
    assert.equal(png.readUInt32BE(20), viewport[1], 'PNG height');
    const path = join(outputDir, `real-${name}.png`);
    await writeFile(path, png);
    report.screenshots.push(path);
  }

  async function agentsReady(mode) {
    await waitVisible('#agentList');
    await until(async () => (await value('#agentFamily')) !== 'Loading families' &&
      ((await count(agentRows)) || await visible('#agentListEmpty') &&
        (await text('#agentListEmpty')) !== 'Loading family'), `${mode} family or empty state`);
    await frames();
  }

  async function spendReady() {
    await waitVisible('#apiBtn');
    await until(async () => await count('#ledgerTabs button'), 'Spend ledger day tabs');
    await frames();
  }

  const response = await fetch(origin + lineagePath, { signal: AbortSignal.timeout(10_000) });
  assert.ok(response.ok, `Could not read demo lineage: HTTP ${response.status}`);
  const demo = await response.json();
  const tiny = demo.families.find((family) => family.root_id === demo.roots[1]?.id);
  assert.equal(tiny?.totals.agents, 2, 'Expected the existing two-agent second demo family');
  const synthetic = syntheticLineage(demo);
  const syntheticBody = Buffer.from(JSON.stringify(synthetic)).toString('base64');

  await check('Now fits 1440 by 900 with ten active agents', async () => {
    const sample = demo.attention.find((node) => node.status === 'live');
    const waiting = demo.attention.filter((node) => node.status === 'waiting');
    await size(...sizes[0]);
    try {
      for (const working of [10, 8]) {
        const running = Array.from({ length: working }, (_, i) => ({
          ...sample, id: `fixture-worker-${i}`, project: `Project ${i + 1}`,
          title: 'An agent with a very long working title '.repeat(3).trim(),
          doing: 'Bash',
        }));
        const projects = { ...demo.projects };
        for (const node of running) projects[node.project] = { working: 1, waiting: 0 };
        const data = { ...demo, projects, attention: [...running, ...waiting.slice(0, 10 - working)] };
        fixture = Buffer.from(JSON.stringify(data)).toString('base64');
        await load('demo');
        assert.equal(await count('.project-lane'), working);
        assert.equal(await count('.attention-ticket'), 10 - working);
        assert.equal(await evaluate('document.documentElement.scrollHeight'), 900, `Now with ${working} working`);
      }
      await size(...sizes[1]);
      await frames();
      const visibleSteps = await evaluate(`[...document.querySelectorAll(".work-step")].filter(step =>
        step.textContent.includes("running a command") && step.scrollWidth <= step.clientWidth + 1).length`);
      assert.equal(visibleSteps, 8, 'Current actions remain readable beside long titles at 1280');
    } finally {
      fixture = undefined;
    }
  });

  await check('Now controls and attention tickets', async () => {
    await size(...sizes[0]);
    await load('demo');
    const theme = () => attr('html', 'data-theme');
    await click('#themeBtn', async () => (await theme()) === 'light', 'light theme');
    await click('#themeBtn', async () => (await theme()) === 'dark', 'dark theme');
    await click('#notifyBtn', async () => (await attr('#notifyBtn', 'aria-pressed')) === 'true', 'notifications enabled');
    await click('#notifyBtn', async () => (await attr('#notifyBtn', 'aria-pressed')) === 'false', 'notifications disabled');
    const tickets = () => count('#attentionTickets .attention-ticket');
    const collapsed = await tickets();
    const expanded = () => attr('#attentionMore', 'aria-expanded');
    await click('#attentionMore', async () => (await expanded()) === 'true' && (await tickets()) > collapsed,
      'attention tickets expand');
    await click('#attentionMore', async () => (await expanded()) === 'false' && (await tickets()) === collapsed,
      'attention tickets collapse');
    const ticket = '#attentionTickets .attention-ticket';
    await click(ticket, async () => await visible('#agentSelectedTitle'),
      'attention ticket opens agent detail');
    await routeIs('agents');
    await size(...sizes[2]);
    await closeAgent();
  });

  await check('Project navigation, quiet projects and a running thread', async () => {
    await size(...sizes[0]);
    await load('demo');
    const quiet = '.quiet-projects summary';
    await click(quiet, () => visible('.quiet-projects[open] li'), 'quiet project disclosure opens');
    await click(quiet, async () => !(await visible('.quiet-projects[open] li')), 'quiet project disclosure closes');
    await click('.room-project', () => visible('#clearProject'), 'project filter opens');
    await click('#clearProject', async () => !(await visible('#clearProject')), 'returns to all projects');
    await click('.current-work', () => visible('#agentSelectedTitle'), 'running thread opens agent details');
    await click('.room-brand', () => visible('#nowPage'), 'WAMT mark opens Now');
    await size(...sizes[2]);
    await click('#nowProject', async () => (await value('#nowProject')) !== '' &&
      /^#\/now\?project=/.test(await evaluate('location.hash')), 'phone project filter selects a named project', {
        afterInput: async () => { await key('Escape', 27); await key('End', 35); },
      });
  });

  await check('Open in T3 links target the installed thread route', async () => {
    await size(...sizes[0]);
    await load('real');
    const pending = '.attention-menu summary';
    const selector = '.attention-menu[open] a';
    await evaluate(`document.addEventListener('click', (event) => {
      const link = event.target.closest('a[href^="t3code://"]');
      if (!link) return;
      event.preventDefault();
      document.body.dataset.checkedProtocol = link.href;
    }, true)`);
    const validate = async () => /^t3code:\/\/threads\/[^/]+\/[^/?#]+$/.test(
      await attr('body', 'data-checked-protocol'));
    if (await visible(pending)) {
      await click(pending, () => visible(selector), 'ticket menu exposes Open in T3');
      await click(selector, validate, 'ticket targets the installed thread route');
    }
    await openRoute('agents', () => agentsReady('real'));
    await openAgent();
    const link = '#agentDetail a[href^="t3code://"]';
    if (!(await visible(link))) await click('#agentDetail [data-agent-sibling]', () => visible(link), 'helper with a T3 thread');
    await click(link, validate, 'agent targets the installed thread route');
  });

  for (const mode of ['real', 'demo']) {
    await check(`${mode} feed filters and route independence`, async () => {
      await size(...sizes[0]);
      await load(mode);
      const modes = await dom(() => all('#feedFilters button').map((b) => b.dataset.f));
      assert.ok(modes.length >= 2 && modes.every(Boolean), 'At least two feed filter buttons are required');
      const selected = () => attr('#feedFilters button[aria-pressed="true"]', 'data-f');
      const initial = await selected();
      const different = modes.find((filter) => filter !== initial);
      const before = await html('#feed');
      await click(`#feedFilters button[data-f="${different}"]`, async () =>
        (await selected()) === different && (mode === 'real' || (await html('#feed')) !== before), 'feed filter changes');
      await openRoute('agents');
      await openRoute('now');
      assert.equal(await selected(), different, 'Agents navigation changed the feed filter');
      await click(`#feedFilters button[data-f="${initial}"]`, async () => (await selected()) === initial,
        'initial feed filter restored');
    });
  }

  await check('Agents views, search, siblings, drilldown and dismiss', async () => {
    await size(...sizes[2]);
    await load('demo', 'agents');
    await agentsReady('demo');
    await switchView('history');
    await switchView('running');
    const before = await count(agentRows);
    await search('no-acceptance-agent-matches', async () => (await count(agentRows)) === 0 && !!(await text('#agentList')));
    await search('', async () => (await count(agentRows)) === before);
    await openAgent();
    const sibling = '#agentDetail [data-agent-sibling]';
    const first = await html('#agentDetail');
    await click(sibling, async () => await visible('#closeAgent') && (await html('#agentDetail')) !== first,
      'agent sibling changes the detail');
    const thread = '#agentDetail [data-thread]';
    await click(thread, async () => await visible('#drill') && await visible('#drillTitle'),
      'thread drilldown opens and renders');
    assert.ok(await dom(() => all('#drill .sheet, #drill .tablewrap').every((el) =>
      el.scrollWidth <= el.clientWidth + 1)), 'Narrow drill-down has no horizontal scroll');
    await click('#drillClose', async () => !(await visible('#drill')), 'thread drilldown closes');
    await closeAgent();
  });

  await check('Agent keyboard selection and layered Escape', async () => {
    await size(...sizes[2]);
    await load('demo', 'agents');
    await agentsReady('demo');
    await search('migration plan', async () => (await count(agentRows)) > 0);
    await key('ArrowDown', 40);
    await key('Enter', 13);
    await until(async () => /Check the migration plan/.test(await text('#agentSelectedTitle')), 'matching agent selected by keyboard');
    await click('#agentDetail [data-thread]', async () => await visible('#drillTitle'), 'drill-down above agent detail');
    await key('Escape', 27);
    assert.ok(!(await visible('#drill')) && await visible('#closeAgent'), 'First Escape closes just the drill-down');
    await key('Escape', 27);
    assert.ok(!(await visible('#closeAgent')), 'Second Escape closes agent detail');
  });

  await check('History lead folding and linked ancestry', async () => {
    await size(...sizes[0]);
    await load('demo', 'agents');
    await agentsReady('demo');
    await switchView('history');
    const before = await count(agentRows);
    const fold = '[data-agent-fold]';
    await click(fold, async () => (await attr(fold, 'aria-expanded')) === 'true' &&
      (await count(agentRows)) > before, 'historical lead expands its helpers');
    await click(fold, async () => (await attr(fold, 'aria-expanded')) === 'false' &&
      (await count(agentRows)) === before, 'historical lead folds its helpers');
    await switchView('running');
    await search('migration plan', async () => (await count(agentRows)) > 0);
    await openAgent();
    const ancestor = '#agentDetail .agent-crumb a';
    await click(ancestor, async () => /release train/.test(await text('#agentSelectedTitle')), 'breadcrumb selects the main thread');
  });

  await check('Spend ledger, diet and timeline controls', async () => {
    await size(...sizes[0]);
    await load('demo', 'spend');
    await spendReady();
    assert.equal(await evaluate(`(() => {
      const live = S.live;
      const spark = live.spark;
      const start = spark.start + (spark.w.length - 1) * spark.step;
      try {
        S.live = { ...live, window: { ...live.window, active: true, start_ms: start } };
        renderSpark();
        const marker = document.querySelector('#spark [data-window-opened]');
        const { x, width } = marker.getBBox();
        return x >= 0 && x + width <= marker.ownerSVGElement.viewBox.baseVal.width;
      } finally {
        S.live = live;
        renderSpark();
      }
    })()`), true, 'Window-open annotation fits near the right edge of the chart');
    const pressed = await attr('#apiBtn', 'aria-pressed');
    const ledger = await html('#ledger');
    await click('#apiBtn', async () => (await attr('#apiBtn', 'aria-pressed')) !== pressed &&
      (await html('#ledger')) !== ledger, 'API pricing and ledger change');
    for (const [tabs, panel] of [['ledgerTabs', 'ledger'], ['dietTabs', 'diet'], ['whenTabs', 'when']]) {
      const next = `#${tabs} button[aria-selected="false"]`;
      await waitVisible(next);
      const day = await attr(next, 'data-i');
      const before = await html(`#${panel}`);
      const target = `#${tabs} button[data-i="${day}"]`;
      await click(target, async () => (await attr(target, 'aria-selected')) === 'true' &&
        (await html(`#${panel}`)) !== before, `${panel} day content changes`);
    }
  });

  await check('Spend search, exports and calibration', async () => {
    await size(...sizes[0]);
    await load('demo', 'spend');
    await spendReady();
    await evaluate(`Object.defineProperty(navigator, 'clipboard', {value: {
      writeText: async (text) => { document.body.dataset.testClipboard = text; }
    }})`);
    await click('#boardFilter', async () => (await value('#boardFilter')) === 'no-control-room-match' &&
      await count('#board [data-thread]') === 0, 'live usage filters by title', {
      afterInput: () => send('Input.insertText', { text: 'no-control-room-match' }),
    });
    await key('a', 65, 2);
    await key('Backspace', 8);
    await until(async () => await count('#board [data-thread]'), 'live usage filter resets');
    for (const day of ['0', '1']) {
      const before = await attr('body', 'data-test-clipboard');
      await click(`[data-copy="${day}"]`, async () => {
        const copied = await attr('body', 'data-test-clipboard');
        return copied && copied !== before;
      }, 'copy standup text');
    }
    await evaluate(`document.addEventListener('click', (event) => {
      if (!event.target.closest('a[download]')) return;
      event.preventDefault();
      document.body.dataset.checkedDownload = event.target.closest('a[download]').download;
    }, true)`);
    await click('[data-csv]', async () => /\.csv$/.test(await attr('body', 'data-checked-download')), 'CSV download');
    if (await visible('#calOpen')) {
      await click('#calOpen', () => visible('#calIn'), '5-hour calibration opens');
      await click('#calIn', async () => (await value('#calIn')) === '65', '5-hour calibration accepts percent', {
        afterInput: () => send('Input.insertText', { text: '65' }),
      });
      await click('#calSet', async () => (await text('#calOpen')) === 'recalibrate', '5-hour calibration applies');
      await click('#calOpen', () => visible('#calClear'), '5-hour calibration reopens');
      await click('#calClear', async () => (await text('#calOpen')) !== 'recalibrate', '5-hour calibration clears');
      await click('#calOpen', () => visible('#calClose'), '5-hour calibration opens again');
      await click('#calClose', async () => !(await visible('#calIn')), '5-hour calibration cancels');
    }
    if (await visible('#wkOpen')) {
      await click('#wkOpen', () => visible('#wkIn'), 'weekly calibration opens');
      await click('#wkIn', async () => (await value('#wkIn')) === '45', 'weekly calibration accepts percent', {
        afterInput: () => send('Input.insertText', { text: '45' }),
      });
      const reset = await evaluate('weekInputTime(now() + 4 * 86400000)');
      await click('#wkReset', async () => (await value('#wkReset')) === reset, 'weekly calibration accepts reset time', {
        afterInput: () => dom((value) => { q('#wkReset').value = value; }, reset),
      });
      await click('#wkSet', async () => (await text('#wkOpen')) === 'recalibrate', 'weekly calibration applies');
      await click('#wkOpen', () => visible('#wkClear'), 'weekly calibration reopens');
      await click('#wkClear', async () => (await text('#wkOpen')) !== 'recalibrate', 'weekly calibration clears');
      await click('#wkOpen', () => visible('#wkIn'), 'weekly calibration opens again');
      await click('#wkCancel', async () => !(await visible('#wkIn')), 'weekly calibration cancels');
    }
    for (const selector of ['#board [data-thread]', '#when [data-thread]', '#ledger tr[data-thread]', '#days tr[data-thread]']) {
      if (await visible(selector)) {
        await click(selector, () => visible('#drillTitle'), 'Spend thread opens a drill-down');
        await click('#drillClose', async () => !(await visible('#drill')), 'Spend thread closes');
      }
    }
  });

  await check('Browser Back across routes and direct thread link', async () => {
    await size(...sizes[0]);
    await load('demo');
    await openRoute('agents');
    await openRoute('spend');
    for (const route of ['agents', 'now']) {
      const history = await send('Page.getNavigationHistory');
      assert.ok(history.currentIndex > 0, 'Back entry should exist');
      await send('Page.navigateToHistoryEntry', { entryId: history.entries[history.currentIndex - 1].id });
      await routeIs(route);
    }
    await load('demo', 'now', 'dark', { thread: demo.tree.thread });
    await waitVisible('#drillTitle');
    await click('#drillClose', async () => !(await visible('#drill')), 'linked thread detail closes');
    await load('demo', 'now');
    await click('.current-work', () => visible('#agentSelectedTitle'), 'running path opens agent');
    await click('#openAgentDrill', () => visible('#drillTitle'), 'drill-down opens from agent');
    const history = await send('Page.getNavigationHistory');
    await send('Page.navigateToHistoryEntry', { entryId: history.entries[history.currentIndex - 1].id });
    await routeIs('now');
    assert.ok(!(await visible('#drill')), 'Back closes the drill-down while returning to Now');
  });

  for (const route of Object.keys(pages)) {
    await check(`deep link #/${route}`, async () => {
      await load('demo', route);
      assert.equal(await evaluate('location.hash'), `#/${route}`);
    });
  }

  await check('Direct agent URL preserves both family and selection', async () => {
    await size(...sizes[2]);
    const helper = tiny.tree.kids[0];
    const params = new URLSearchParams({ family: tiny.root_id, agent: helper.id });
    await load('demo', 'agents?' + params);
    await until(async () => (await value('#agentFamily')) === tiny.root_id &&
      (await text('#agentSelectedTitle')) === helper.title, 'direct family and agent selection');
    assert.equal(await attr('#agentDetail', 'aria-modal'), 'true');
    assert.equal(await evaluate("modelName('opencode/muse-ember-1.1-free')"), 'Muse Ember 1.1 (free)');
    await closeAgent();
    assert.equal(await value('#agentFamily'), tiny.root_id, 'Closing preserves the family');
  });

  await check('A missing family preserves the agent link until it appears', async () => {
    await size(...sizes[2]);
    const helper = tiny.tree.kids[0];
    const route = 'agents?' + new URLSearchParams({ family: tiny.root_id, agent: helper.id });
    lineageMiss = { root: tiny.root_id };
    try {
      await load('real', route);
      await until(async () => /Could not load agent details/.test(await text('#agentDetailBody')), 'transient family miss');
      assert.equal(await evaluate('location.hash'), '#/' + route);
      lineageMiss.body = JSON.stringify({ ...demo, ...tiny });
      await evaluate('loadLineage({ update: true }).then(() => true)');
      await until(async () => (await text('#agentSelectedTitle')) === helper.title, 'original agent after refresh');
      assert.equal(await evaluate('location.hash'), '#/' + route);
    } finally {
      lineageMiss = undefined;
    }
  });

  await check('Large families page helpers and dismiss the phone sheet', async () => {
    fixture = syntheticBody;
    try {
      await size(...sizes[2]);
      const params = new URLSearchParams({ family: synthetic.root_id, agent: synthetic.tree.id });
      await load('synthetic', 'agents?' + params);
      await waitVisible('#agentHelperMore');
      const before = await count('#agentDetail [data-agent-sibling]');
      await click('#agentHelperMore', async () => (await count('#agentDetail [data-agent-sibling]')) > before,
        'helper list shows its next page');
      await click('#agentVeil', async () => !(await visible('#closeAgent')), 'tapping outside closes agent details', { yFraction: 0.08 });
    } finally {
      fixture = undefined;
    }
  });

  for (const mode of ['real', 'demo', 'tiny', 'synthetic']) {
    fixture = mode === 'synthetic' ? syntheticBody : undefined;
    for (const viewport of sizes) {
      await check(`${mode} ${viewport.join('x')} measurement`, async () => {
        await size(...viewport);
        const requestsBefore = intercepted;
        await load(mode);
        await metric(mode, viewport, 'now', 'now');
        await watchAgentRender();
        await openRoute('agents', () => agentsReady(mode));
        const routeClick = report.clicks.at(-1);
        let runningClick = routeClick;
        if (mode === 'tiny') {
          await chooseTiny(tiny.root_id);
          runningClick = report.clicks.at(-1);
        }
        if (mode === 'synthetic') {
          assert.ok(intercepted > requestsBefore, 'Synthetic lineage request was intercepted');
          assert.equal(await value('#agentFamily'), synthetic.root_id, 'Synthetic family is selected');
        }
        const capacity = { demo: demo.totals.agents, tiny: tiny.totals.agents, synthetic: 2000 }[mode];
        const initialRender = runningClick;
        const runningCpu = await evaluate('agentRenderSamples.at(-1) || null');
        if (await count(agentRows)) runningClick = await openAgent();
        await metric(mode, viewport, 'running', 'agents', runningClick, capacity);
        report.metrics.at(-1).listReadyMs = initialRender?.renderMs ?? null;
        report.metrics.at(-1).listRenderMs = runningCpu ? round(runningCpu.ms) : null;
        if (await visible('#closeAgent')) await closeAgent();
        await switchView('history');
        const historyRender = report.clicks.at(-1);
        const historyCpu = await evaluate('agentRenderSamples.at(-1) || null');
        const historyClick = await count(`${agentRows}:not([aria-selected="true"])`) ? await openAgent() : historyRender;
        await metric(mode, viewport, 'history', 'agents', historyClick, capacity);
        report.metrics.at(-1).listReadyMs = historyRender?.renderMs ?? null;
        report.metrics.at(-1).listRenderMs = historyCpu ? round(historyCpu.ms) : null;
        if (await visible('#closeAgent')) await closeAgent();
        if (mode === 'synthetic') {
          await search('Synthetic agent 1999', async () =>
            (await count(agentRows)) === 1 && /Synthetic agent 1999/.test(await text('#agentList')));
          await search('', async () => (await count(agentRows)) > 1);
        }
        await openRoute('spend', spendReady);
        await metric(mode, viewport, 'spend', 'spend', report.clicks.at(-1));
      });
    }
  }
  fixture = undefined;

  const shots = [
    ['1440x900-dark-now', sizes[0], {}],
    ['1440x900-dark-agents-running', sizes[0], { route: 'agents' }],
    ['1440x900-dark-agents-history', sizes[0], { route: 'agents', view: 'history' }],
    ['1440x900-dark-spend', sizes[0], { route: 'spend' }],
    ['420x844-dark-now', [420, 844], {}],
    ['390x844-dark-agents-sheet', sizes[2], { route: 'agents', detail: true }],
    ['1280x800-light-now', sizes[1], { theme: 'light' }],
  ];
  for (const [name, viewport, options] of shots) {
    await check(`screenshot ${name}`, () => screenshot(name, viewport, options));
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    edge: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('Usage: node tools/check-control-room.mjs [--out DIRECTORY] [--edge EDGE_EXE]');
    console.log(`Requires Node 22+, Edge and a running control room at ${origin}.`);
    console.log('Outputs report.json and real PNG screenshots. A failed check exits nonzero.');
    return;
  }
  assert.ok(typeof WebSocket === 'function', 'Node 22+ is required for the built-in WebSocket');
  const output = values.out ? resolve(values.out) : await mkdtemp(join(tmpdir(), 'wamt-control-room-'));
  await mkdir(output, { recursive: true });
  const profile = await mkdtemp(join(output, 'edge-profile-'));
  const edge = spawn(values.edge || edgePath(), [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let spawnError;
  edge.on('error', (error) => { spawnError = error; });
  let cdp;
  try {
    const port = await until(async () => {
      if (spawnError) throw spawnError;
      if (edge.exitCode !== null) throw new Error(`Edge exited during startup (${edge.exitCode})`);
      try {
        const data = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
        return Number(data.split(/\r?\n/)[0]);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      }
    }, 'Edge DevTools port', 15_000);
    assert.ok(port >= 1024 && port <= 65535 && port !== 7317 && port !== 17317, 'Unexpected DevTools port');
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
    assert.ok(response.ok, `Edge target list returned HTTP ${response.status}`);
    const targets = await response.json();
    const target = targets.find((item) => item.type === 'page');
    assert.ok(target?.webSocketDebuggerUrl, 'Edge did not expose a page target');
    cdp = await Cdp.connect(target.webSocketDebuggerUrl);
    await run(cdp, output);
  } catch (error) {
    report.checks.push({ name: 'harness', pass: false, error: error.message });
    console.error(error);
  } finally {
    if (cdp?.socket.readyState === WebSocket.OPEN) {
      try {
        await cdp.send('Browser.close');
      } catch {
        cdp.socket.close();
      }
    }
    if (edge.pid && edge.exitCode === null && edge.signalCode === null) edge.kill();
    assert.equal(dirname(profile), output);
    try {
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      report.checks.push({ name: 'Edge profile cleanup', pass: false, error: error.message });
    }
    await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }

  console.table(report.metrics.map(({ overflow, ...row }) => row));
  const failures = report.checks.filter(({ pass }) => !pass).length;
  console.log(`${report.checks.length - failures} passed, ${failures} failed. Output: ${output}`);
  if (failures) process.exitCode = 1;
}

await main();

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

let origin = 'http://127.0.0.1:17317';
const lineagePath = '/assets/demo/lineage.json';
const sizes = [[1440, 900], [1280, 800], [390, 844]];
const pages = { now: '#nowPage', agents: '#agentsPage', spend: '#spendPage', prs: '#prsPage', board: '#boardPage' };
const agentRows = '#agentList [data-agent-row]';
const boardCards = '#boardLanes [data-board-card]';
const spendLinks = '#spendPage a[href^="#/spend/"]';
const viewButton = (view) => `[data-agent-view="${view}"]`;
const nav = (route) => `.room-nav a[data-route="${route}"], .room-nav a[href="#/${route}"]`;
const report = { checks: [], clicks: [], metrics: [], screenshots: [] };
const round = (value) => Math.round(value * 10) / 10;
const encode = (body) => Buffer.from(JSON.stringify(body)).toString('base64');
const routeName = (route) => route.split(/[/?]/)[0] || 'now';
const DAY = 24 * 60 * 60 * 1000;

function fixturePr(rootId, agent, at, n = 17) {
  return {
    n, repo: 'wamt-check/control-room', linked: at, state: 'open', draft: false,
    title: 'Exercise the recorded pull request links', url: `https://example.invalid/wamt-check/control-room/pull/${n}`,
    thread: agent.thread, root_id: rootId, thread_title: agent.title, project: agent.project, provider: agent.provider,
  };
}

function fixtureCard(rootId, agent, status, activity) {
  return {
    id: agent.id, root_id: rootId, title: agent.title, project: agent.project, provider: agent.provider,
    model: agent.model, tokens: agent.own, status, activity,
  };
}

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
  const syntheticProject = 'Synthetic board project';
  const boardAgents = [tree, ...tree.kids.flatMap((node) => [node, ...node.kids])];
  const cards = boardAgents.map((node) => fixtureCard(tree.id, { ...node, project: syntheticProject },
    'working', node.last_activity));
  return {
    ...demo, root_id: tree.id, tree, totals, families: [], attention: [], prs: [], cards,
    roots: [{ ...demo.roots[0], id: tree.id, title: tree.title, agents: count, tokens: totals.tokens }],
    providers: [{ provider: tree.provider, instance: tree.instance, agents: count, tokens: totals.tokens }],
  };
}

async function run(cdp, outputDir) {
  const send = cdp.send.bind(cdp);
  let fixture;
  let snapshotFixture;
  let lineageMiss;
  let intercepted = 0;
  let interceptionError;
  let context = '';

  cdp.events.set('Fetch.requestPaused', ({ requestId, request }) => {
    const url = new URL(request.url);
    let body;
    let responseCode = 200;
    if (url.origin === origin) {
      if (url.pathname === '/api/lineage' && url.searchParams.get('root') === lineageMiss?.root) {
        body = lineageMiss.body || encode({});
        if (!lineageMiss.body) responseCode = 404;
      } else if (url.pathname === lineagePath && fixture) {
        intercepted++;
        body = fixture;
      } else if (snapshotFixture && url.pathname === '/api/state') {
        body = snapshotFixture.state;
      } else if (snapshotFixture && url.pathname === '/api/lineage') {
        body = snapshotFixture.lineage;
      }
    }
    if (body) {
      void send('Fetch.fulfillRequest', {
        requestId, responseCode,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body,
      }).catch((error) => { interceptionError = error; });
    } else {
      void send('Fetch.continueRequest', { requestId }).catch((error) => { interceptionError = error; });
    }
  });
  await send('Page.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Fetch.enable', { patterns: [lineagePath, '/api/lineage', '/api/state'].map((path) =>
    ({ urlPattern: `${origin}${path}*` })) });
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
    const visible = (el) => !!el && getComputedStyle(el).visibility === 'visible'
      && !el.closest('details:not([open]) > :not(summary)')
      && [...el.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0);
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
  const hrefSelector = (href) => `a[href=${JSON.stringify(href)}]`;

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
    await routeIs(routeName(route));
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
    for (const id of ['agentList', 'agentDetail', 'drillBody', 'boardLanes']) {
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
      let clipped = x < 0 || x >= innerWidth || y < 0 || y >= innerHeight;
      for (let parent = el.parentElement; parent && !clipped; parent = parent.parentElement) {
        const { overflowX, overflowY } = getComputedStyle(parent);
        const rect = parent.getBoundingClientRect();
        clipped = /auto|scroll/.test(overflowX) && (x < rect.left || x >= rect.left + parent.clientWidth) ||
          /auto|scroll/.test(overflowY) && (y < rect.top || y >= rect.top + parent.clientHeight);
      }
      if (clipped) {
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
    entry.panelClickScrollDelta = Object.fromEntries(['agentList', 'agentDetail', 'drillBody', 'boardLanes']
      .filter((id) => id in entry.before && id in entry.after)
      .map((id) => [id, entry.after[id] - entry.before[id]]));
  }

  async function openRoute(route, ready = async () => {}) {
    await click(nav(route), async () => {
      const hash = await evaluate('location.hash');
      return hash.startsWith('#/') && routeName(hash.slice(2)) === route && await visible(pages[route]);
    }, `${route} route and page`, { afterInput: ready });
    await routeIs(route);
    return report.clicks.at(-1);
  }

  async function backTo(hash) {
    const history = await send('Page.getNavigationHistory');
    assert.ok(history.currentIndex > 0, 'Back entry should exist');
    await send('Page.navigateToHistoryEntry', { entryId: history.entries[history.currentIndex - 1].id });
    await until(async () => (await evaluate('location.hash')) === hash, `Back to ${hash || 'the initial URL'}`);
    await routeIs(routeName(hash.slice(2)));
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

  async function metric(mode, viewport, view, route, clickEntry, inputAgents = null, inputCards = null) {
    const [width, height] = viewport;
    const data = await dom((selector, rowsSelector, routeName, cardSelector) => {
      const page = q(selector);
      const root = document.scrollingElement;
      const sections = [...page.children].filter(visible);
      const left = Math.min(...sections.map((el) => el.getBoundingClientRect().left));
      const right = Math.max(...sections.map((el) => el.getBoundingClientRect().right));
      const candidates = [
        [selector, page], ['#agentList', q('#agentList')], ['#agentDetail', q('#agentDetail')],
        ...all('#roomRail .room-projects, #spendPage .tablewrap, #spendPage .cmpwrap, #spendPage .when-scroll, ' +
          '#prsPage .tablewrap, #boardLanes, #boardLanes [data-board-lane]').map((el, index) =>
          [`scroll region ${index}`, el]),
      ];
      const overflow = Object.fromEntries(candidates.filter(([, el]) => visible(el)).map(([name, el]) =>
        [name, Math.max(0, el.scrollWidth - el.clientWidth)]));
      const rowSelector = {
        agents: rowsSelector,
        now: '.work-path, #attentionTickets .attention-ticket, #feed > *',
        spend: '#board [data-thread], #outside [data-thread], #when [data-thread], #spendPage tbody tr',
        prs: '#prsPage .prs-row',
        board: cardSelector,
      }[routeName];
      const rows = all(rowSelector);
      const spendBody = routeName === 'spend' ? q('#spendBody') : null;
      return {
        viewportWidth: innerWidth, viewportHeight: innerHeight, documentHeight: root.scrollHeight,
        documentOverflowPx: Math.max(0, root.scrollWidth - root.clientWidth),
        pageWidthPx: page.getBoundingClientRect().width,
        contentWidthPx: sections.length ? right - left : page.getBoundingClientRect().width,
        renderedCount: rows.filter(visible).length, mountedCount: rows.length,
        spendBodyHeight: spendBody?.scrollHeight ?? null,
        spendBodyViewport: spendBody?.clientHeight ?? null,
        runningAgents: Number(q('#topWorking b')?.textContent),
        familyAgents: routeName === 'agents' ? ROOM.family?.totals.agents : null, overflow, scrollY,
      };
    }, pages[route], agentRows, route, boardCards);
    const { overflow, ...rest } = data;
    const entry = {
      mode, viewport: `${width}x${height}`, route, view, inputAgents, inputCards,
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
    if (['agents', 'board', 'spend'].includes(route) ||
        (route === 'now' && width === 1440 && data.runningAgents <= 10)) {
      assert.equal(data.documentHeight, height, `${view} fits the viewport`);
    }
    for (const [selector, pixels] of Object.entries(overflow)) {
      assert.ok(pixels <= 1, `${selector} overflows by ${pixels}px`);
    }
    if (inputCards === 2000) {
      assert.ok(data.renderedCount > 0 && data.mountedCount <= 120,
        `Expected 1 to 120 mounted cards for 2,000 cards, found ${data.mountedCount}`);
    }
  }

  async function screenshot(name, viewport, { route = '', view, detail, theme = 'dark', crop } = {}) {
    await size(...viewport);
    await load('real', route, theme);
    await routeReady(routeName(route));
    if (route.startsWith('spend/')) await openSpendTab('#/' + route);
    if (view) await switchView(view);
    if ((detail || route === 'agents') && await count(agentRows)) await openAgent();
    else await evaluate('window.scrollTo({ top: 0, behavior: "instant" })');
    await evaluate('document.fonts.ready.then(() => true)');
    await frames();
    const clip = crop ? await dom((selector) => {
      const { left, top, right, bottom } = q(selector).getBoundingClientRect();
      const x = Math.floor(left), y = Math.floor(top);
      return { x, y, width: Math.ceil(right) - x, height: Math.ceil(bottom) - y, scale: 1 };
    }, crop) : undefined;
    const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, clip });
    const png = Buffer.from(data, 'base64');
    assert.equal(png.readUInt32BE(16), clip?.width ?? viewport[0], 'PNG width');
    assert.equal(png.readUInt32BE(20), clip?.height ?? viewport[1], 'PNG height');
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

  async function spendTabs() {
    await waitVisible(spendLinks);
    return dom((selector) => [...new Set(all(selector).filter(visible).map((el) => el.getAttribute('href')))], spendLinks);
  }

  async function spendReady() {
    await spendTabs();
    await until(() => evaluate('Boolean(S.live && S.days)'), 'Spend usage and day data');
    await frames();
  }

  async function openSpendTab(hash) {
    const target = `#spendPage ${hrefSelector(hash)}`;
    const selected = async () => ['page', 'true'].includes(await attr(target, 'aria-current')) ||
      (await attr(target, 'aria-selected')) === 'true';
    let entry = null;
    if ((await evaluate('location.hash')) === hash) {
      await until(selected, `${hash} tab selection`);
    } else {
      await click(target, async () => (await evaluate('location.hash')) === hash && await selected(),
        `${hash} URL and selected tab`);
      await routeIs('spend');
      entry = report.clicks.at(-1);
    }
    if (hash === '#/spend/when') await waitVisible('#when .when-peak, #when .when-empty');
    return entry;
  }

  async function findSpendControl(selector, tabs, optional = false) {
    if (await visible(selector)) return true;
    for (const hash of tabs) {
      await openSpendTab(hash);
      if (await visible(selector)) return true;
    }
    assert.ok(optional, `No Spend tab shows ${selector}`);
    return false;
  }

  async function routeReady(route) {
    if (route === 'agents') await agentsReady('real');
    if (route === 'spend') await spendReady();
    if (route === 'prs') await until(async () => {
      const content = await text('#prsGroups');
      return content && !/^(Reading|Loading)/i.test(content);
    }, 'PR rows or empty state');
    if (route === 'board') await until(async () => {
      const content = await text('#boardLanes');
      return content && !/^Loading/i.test(content);
    }, 'Board lanes or empty state');
    await frames();
  }

  const response = await fetch(origin + lineagePath, { signal: AbortSignal.timeout(10_000) });
  assert.ok(response.ok, `Could not read demo lineage: HTTP ${response.status}`);
  const demo = await response.json();
  const state = JSON.parse(await readFile(new URL('../ui/assets/demo/state.json', import.meta.url), 'utf8'));
  const tiny = demo.families.find((family) => family.root_id === demo.roots[1]?.id);
  assert.equal(tiny?.totals.agents, 2, 'Expected the existing two-agent second demo family');
  const tinyAttention = demo.attention.filter((node) => node.root_id === tiny.root_id);
  const tinyProjects = new Set(tinyAttention.map((node) => node.project));
  const tinyBody = encode({
    ...demo,
    attention: tinyAttention,
    projects: Object.fromEntries(Object.entries(demo.projects).filter(([project]) => tinyProjects.has(project))),
    prs: [fixturePr(tiny.root_id, tiny.tree, demo.now)],
    cards: [
      fixtureCard(tiny.root_id, tiny.tree, 'working', tiny.tree.last_activity),
      fixtureCard(tiny.root_id, tiny.tree.kids[0], 'waiting', tiny.tree.kids[0].last_activity),
    ],
  });
  const synthetic = syntheticLineage(demo);
  const syntheticBody = encode(synthetic);

  await check('Errors expire after six hours and waiting stays visible', async () => {
    const sixHours = 6 * 60 * 60 * 1000;
    const sample = demo.attention.find((node) => node.status === 'failed');
    const attention = [
      { ...sample, id: 'fixture-error-fresh', title: 'Recent error', since: demo.now - sixHours + 30_000 },
      { ...sample, id: 'fixture-error-old', title: 'Expired error', since: demo.now - sixHours - 30_000 },
      { ...sample, id: 'fixture-waiting-old', title: 'Long-standing request', since: demo.now - 30 * DAY,
        status: 'waiting', failure: null, waiting_kind: 'approval' },
    ];
    fixture = encode({ ...demo, attention });
    try {
      await size(...sizes[0]);
      await load('demo');
      const ticket = (title) => `#attentionTickets .attention-ticket[title="${title}"]`;
      await waitVisible(ticket('Recent error'));
      assert.ok(!(await visible(ticket('Expired error'))), 'Errors older than six hours are hidden');
      assert.ok(await visible(ticket('Long-standing request')), 'A thirty-day wait still needs attention');
      assert.equal(await text('#topAttention b'), '2');
      await dom((at) => onLive({ ...S.live, now: at }), demo.now + 60_000);
      await until(async () => !(await visible(ticket('Recent error'))) && await text('#topAttention b') === '1',
        'the recent error expires and the summary count follows');
      assert.ok(await visible(ticket('Long-standing request')), 'Waiting survives the same clock update');
    } finally {
      fixture = undefined;
    }
  });

  await check('Dismissed attention persists until the request state changes', async () => {
    const sample = demo.attention.find((node) => node.status === 'waiting');
    const waiting = { ...sample, id: 'fixture-dismiss', title: 'Dismiss this request', waiting_kind: 'approval', since: demo.now - 10_000 };
    const ticket = '#attentionTickets .attention-ticket[title="Dismiss this request"]';
    const showRequest = (node) => { fixture = encode({ ...demo, attention: [node] }); };
    showRequest(waiting);
    try {
      await size(...sizes[0]);
      await load('demo');
      await waitVisible(ticket);
      assert.equal(await text('#topAttention b'), '1');
      const dismiss = '#attentionTickets [data-dismiss-attention="fixture-dismiss"]';
      await click('#attentionTickets .attention-menu summary', () => visible(dismiss), 'attention menu exposes Dismiss');
      assert.equal(await dom(() => {
        const menu = q('.attention-menu');
        const control = menu.querySelector('summary');
        const previous = menu.parentElement.querySelector('time').textContent;
        control.focus();
        S.skew += 600_000;
        try { drawNow(); }
        finally { S.skew -= 600_000; }
        return menu.open && menu.isConnected && document.activeElement === control &&
          menu.parentElement.querySelector('time').textContent !== previous;
      }), true, 'Updating the ticket time preserves its open menu and focus');
      await click(dismiss, async () => !(await visible(ticket)) && await text('#topAttention b') === '0',
        'the dismissed request and summary count update');
      await load('demo');
      assert.ok(!(await visible(ticket)), 'A fresh document keeps the same request dismissed');
      assert.equal(await text('#topAttention b'), '0');
      showRequest({ ...waiting, waiting_kind: 'input', since: waiting.since + 60_000 });
      await load('demo');
      await waitVisible(ticket);
      assert.equal(await text('#topAttention b'), '1', 'The changed request needs attention again');
      showRequest(waiting);
      await load('demo');
      await waitVisible(ticket);
    } finally {
      fixture = undefined;
    }
  });

  await check('Quiet rail starts collapsed and each distinct lead appears once per project', async () => {
    const sample = demo.attention.find((node) => node.status === 'live');
    const attention = ['Active fixture A', 'Active fixture B'].flatMap((project, p) =>
      [0, 1].flatMap((index) => {
        const lead = { ...sample, id: `fixture-lead-${p}-${index}`, title: `Lead ${p}.${index}`,
          edge: 'launched', path: [], project };
        return [lead, { ...sample, id: `${lead.id}-helper`, title: `Helper ${p}.${index}`,
          edge: 'lineage', path: [lead], project }];
      }));
    const projects = {
      'Active fixture A': { working: 4, waiting: 0, last_activity: demo.now },
      'Active fixture B': { working: 4, waiting: 0, last_activity: demo.now },
      'Quiet fixture': { working: 0, waiting: 0, last_activity: demo.now - 2 * DAY },
    };
    fixture = encode({ ...demo, attention, projects });
    try {
      await size(...sizes[0]);
      await load('demo');
      await waitVisible('#quietRail summary');
      assert.equal(await attr('#quietRail', 'open'), null, 'Quiet rail starts collapsed');
      const quietLink = '#quietRail .room-project';
      assert.ok(!(await visible(quietLink)), 'Quiet project links start hidden');
      await click('#quietRail summary', () => visible(quietLink), 'quiet rail opens');
      assert.match(await text(quietLink), /Quiet fixture/);
      await click('#quietRail summary', async () => !(await visible(quietLink)), 'quiet rail closes');
      const leads = await dom(() => all('#runningProjects .project-lane').filter(visible)
        .map((lane) => [...lane.querySelectorAll('[data-work-lead]')].filter(visible).map(row => row.dataset.workLead)));
      assert.deepEqual(leads, [['fixture-lead-0-0', 'fixture-lead-0-1'], ['fixture-lead-1-0', 'fixture-lead-1-1']],
        'Both leads appear once and keep their own working helper');
      assert.equal(await count('#runningProjects .work-helper'), 4);
    } finally {
      fixture = undefined;
    }
  });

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
        fixture = encode(data);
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
    const fourth = '#attentionTickets .attention-card:nth-child(4)';
    await click(`${fourth} summary`, () => visible(`${fourth} button`), 'open the last visible ticket menu');
    assert.equal(await dom((selector) => {
      const button = q(`${selector} button`);
      const menu = button.closest('details');
      const original = ROOM.summary.attention;
      const waiting = original.find((item) => item.status === 'waiting');
      button.focus();
      try {
        ROOM.summary.attention = [{ ...waiting, id: 'earlier-wait', since: 1 }, ...original];
        drawShell();
        return menu.open && menu.isConnected && document.activeElement === button && ROOM.queueOpen;
      } finally {
        ROOM.summary.attention = original;
        ROOM.queueOpen = false;
        menu.open = false;
        drawShell();
      }
    }, fourth), true, 'A new request expands the queue to preserve the focused ticket action');
    const ticket = '#attentionTickets .attention-ticket';
    await click(ticket, async () => await visible('#agentSelectedTitle'),
      'attention ticket opens agent detail');
    await routeIs('agents');
    await size(...sizes[2]);
    await closeAgent();
  });

  await check('Dashboard brand uses the bundled wordmark and returns to Now', async () => {
    for (const name of ['wordmark.svg', 'wordmark-dark.svg']) {
      const asset = await fetch(`${origin}/assets/${name}`);
      assert.equal(asset.headers.get('content-type'), 'image/svg+xml');
      assert.deepEqual(Buffer.from(await asset.arrayBuffer()), await readFile(new URL(`../site/img/${name}`, import.meta.url)));
    }
    for (const theme of ['dark', 'light']) {
      await size(...sizes[0]);
      await load('demo', 'spend', theme);
      assert.ok(await visible('.room-wordmark') && await visible('.room-brand-tagline'));
      assert.equal(await attr('.room-brand', 'aria-label'), 'Who Ate My Tokens?');
      assert.equal(await dom(() => q('#roomRail').scrollWidth - q('#roomRail').clientWidth), 0);
      assert.ok(await dom(() => q('.room-brand-tagline').getBoundingClientRect().right <= q('.room-brand').getBoundingClientRect().right),
        `${theme} tagline fits the brand panel`);
      await click('.room-brand', () => visible('#nowPage'), `${theme} wordmark returns to Now`);
    }
    await size(1000, 800);
    await frames();
    assert.ok(await visible('.room-brand') && !(await visible('.room-wordmark')));
    assert.equal(await attr('.room-brand', 'title'), 'Who Ate My Tokens?');
    await size(...sizes[2]);
    await load('demo', 'spend');
    assert.ok(await visible('.room-mobile-brand') && !(await visible('.room-wordmark')));
    await click('.room-mobile-brand', () => visible('#nowPage'), 'phone logo returns to Now');
    await size(320, 700);
    await frames();
    assert.ok(await visible('.room-mobile-brand'));
    assert.equal(await dom(() => q('#roomTop').scrollWidth - q('#roomTop').clientWidth), 0);
    await size(420, 844);
    assert.ok(await dom(() => {
      const now = q('#nowPage'), tabs = q('#roomRail');
      now.scrollTop = now.scrollHeight;
      return q('.room-today').getBoundingClientRect().bottom <= tabs.getBoundingClientRect().top;
    }), 'The Today strip scrolls fully into view above the fixed tabs');
  });

  await check('Project navigation, quiet projects and a running thread', async () => {
    await size(...sizes[0]);
    await load('demo');
    const quiet = '.quiet-projects summary';
    const countBeforeFilter = await text('#topAttention b');
    await click(quiet, () => visible('.quiet-projects[open] li'), 'quiet project disclosure opens');
    await click(quiet, async () => !(await visible('.quiet-projects[open] li')), 'quiet project disclosure closes');
    await click('.room-project', () => visible('#clearProject'), 'project filter opens');
    assert.equal(await text('#topAttention b'), countBeforeFilter, 'Attention stays global with a project filter');
    assert.ok(await visible('#nowScope'), 'The scoped page explains which panels use the filter');
    await click('#clearProject', async () => !(await visible('#clearProject')), 'returns to all projects');
    await click('.current-work', () => visible('#agentSelectedTitle'), 'running thread opens agent details');
    await click('.room-brand', () => visible('#nowPage'), 'WAMT mark opens Now');
    await size(...sizes[2]);
    await click('#nowProject', async () => (await value('#nowProject')) !== '' &&
      /^#\/now\?project=/.test(await evaluate('location.hash')), 'phone project filter selects a named project', {
        afterInput: async () => { await key('Escape', 27); await key('End', 35); },
      });
  });

  await check('A delayed Now update leaves the current Board populated', async () => {
    await size(...sizes[0]);
    await load('demo', 'board');
    await until(() => count(boardCards), 'The Board has cards');
    await click(nav('now'), () => visible('#nowPage'), 'open Now with the Board cached');
    await evaluate(`(() => {
      const originalFetch = window.fetch;
      window.fetch = (...args) => {
        if (ROOM.route.name === 'now' && String(args[0]).includes('lineage')) {
          return new Promise((resolve) => {
            window.finishNowUpdate = () => resolve(originalFetch(...args));
          });
        }
        return originalFetch(...args);
      };
      loadLineage({ update: true });
    })()`);
    assert.equal(await evaluate('typeof window.finishNowUpdate'), 'function');
    await click(nav('board'), () => visible(boardCards), 'return to Board with the Now update pending');
    await evaluate('window.finishNowUpdate()');
    await until(() => evaluate('!ROOM.requested'), 'The current route refresh finishes');
    assert.ok(await visible(boardCards));
    assert.ok(!(await visible('.board-loading')));
  });

  await check('Opted-in alerts see short waits while the page is hidden', async () => {
    await load('demo');
    assert.equal(await dom(() => {
      const NotificationBefore = window.Notification;
      const live = S.live;
      const captured = [];
      window.Notification = function (title) { captured.push(title); };
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      A.on = true;
      A.primed = true;
      const thread = { id: 'short-wait', title: 'Short wait', waiting: { since: live.now } };
      try {
        onLive({ ...live, threads: [...live.threads, thread] });
        onLive(live);
        return captured.includes('A thread needs you');
      } finally {
        A.on = false;
        delete document.hidden;
        window.Notification = NotificationBefore;
      }
    }), true);
  });

  await check('Open in T3 links target the installed thread route', async () => {
    await size(...sizes[0]);
    await load('real');
    const pending = '.attention-menu:has(a[href^="t3code://"]) summary';
    const selector = '.attention-menu[open] a[href^="t3code://"]';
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
    await check(`${mode} Recent defaults to Milestones and remembers All`, async () => {
      await size(...sizes[0]);
      await load(mode);
      const milestones = '#feedFilters button[data-f="key"]';
      const allEvents = '#feedFilters button[data-f="all"]';
      const selected = () => attr('#feedFilters button[aria-pressed="true"]', 'data-f');
      assert.equal(await text(milestones), 'Milestones');
      assert.equal(await selected(), 'key', 'Milestones is the default');
      if (mode === 'demo') await until(() => count('#feed > [data-key]:not([data-key="none"])'), 'demo events');
      const before = await html('#feed');
      await click(allEvents, async () => (await selected()) === 'all' &&
        (mode === 'real' || (await html('#feed')) !== before), 'Recent shows All events');
      await openRoute('agents');
      await openRoute('now');
      assert.equal(await selected(), 'all', 'All survives route changes');
      await load(mode);
      assert.equal(await selected(), 'all', 'All survives a fresh document');
      await click(milestones, async () => (await selected()) === 'key', 'Milestones selected again');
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
    await size(...sizes[0]);
    await load('demo', 'agents');
    await agentsReady('demo');
    await openAgent();
    const initial = new URLSearchParams((await evaluate('location.hash')).split('?')[1]).get('agent');
    await key('ArrowDown', 40);
    const next = await evaluate('ROOM.items[ROOM.cursor]?.node?.id');
    assert.ok(next && next !== initial, 'Arrow Down changes the keyboard selection after a mouse click');
    await key('Enter', 13);
    await until(() => evaluate(`ROOM.route.agent === ${JSON.stringify(next)}`), 'Enter follows the keyboard selection');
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
    const spend = await spendTabs();
    assert.ok(spend.length >= 2, 'Spend exposes multiple subroute tabs');
    await findSpendControl('#spark svg', spend);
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
    await findSpendControl('#apiBtn', spend);
    const pressed = await attr('#apiBtn', 'aria-pressed');
    const ledger = await html('#ledger');
    await click('#apiBtn', async () => (await attr('#apiBtn', 'aria-pressed')) !== pressed &&
      (await html('#ledger')) !== ledger, 'API pricing and ledger change');
    for (const [tabs, panel] of [['ledgerTabs', 'ledger'], ['dietTabs', 'diet'], ['whenTabs', 'when']]) {
      const next = `#${tabs} button[aria-selected="false"]`;
      await findSpendControl(next, spend);
      const day = await attr(next, 'data-i');
      const before = await html(`#${panel}`);
      const target = `#${tabs} button[data-i="${day}"]`;
      await click(target, async () => (await attr(target, 'aria-selected')) === 'true' &&
        (await html(`#${panel}`)) !== before, `${panel} day content changes`);
      if (panel === 'ledger') {
        assert.equal(await dom((selector) => {
          const tab = q(selector);
          if (document.activeElement !== tab) return false;
          renderLedger();
          return tab === q(selector) && tab === document.activeElement;
        }, target), true, 'Ledger keeps focus on the selected day when data refreshes');
      }
    }
    await openSpendTab('#/spend/ledger');
    assert.equal(await dom(() => {
      const tab = q('#spend-tab-ledger');
      tab.focus();
      return tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
    }), true, 'Spend leaves the browser Alt+Left shortcut available');
  });

  await check('Spend search, exports and calibration', async () => {
    await size(...sizes[0]);
    await load('demo', 'spend');
    await spendReady();
    const spend = await spendTabs();
    await evaluate(`Object.defineProperty(navigator, 'clipboard', {value: {
      writeText: async (text) => { document.body.dataset.testClipboard = text; }
    }})`);
    await findSpendControl('#boardFilter', spend);
    await click('#boardFilter', async () => (await value('#boardFilter')) === 'no-control-room-match' &&
      await count('#board [data-thread]') === 0, 'live usage filters by title', {
      afterInput: () => send('Input.insertText', { text: 'no-control-room-match' }),
    });
    await key('a', 65, 2);
    await key('Backspace', 8);
    await until(async () => await count('#board [data-thread]'), 'live usage filter resets');
    for (const day of ['0', '1']) {
      await findSpendControl(`[data-copy="${day}"]`, spend);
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
    await findSpendControl('[data-csv]', spend);
    await click('[data-csv]', async () => /\.csv$/.test(await attr('body', 'data-checked-download')), 'CSV download');
    if (await findSpendControl('#calOpen', spend, true)) {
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
    if (await findSpendControl('#wkOpen', spend, true)) {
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
      if (await findSpendControl(selector, spend, true)) {
        await click(selector, () => visible('#drillTitle'), 'Spend thread opens a drill-down');
        await click('#drillClose', async () => !(await visible('#drill')), 'Spend thread closes');
      }
    }
  });

  await check('Totals that claim the same scope agree and say which scope they count', async () => {
    await size(...sizes[0]);
    await load('demo');
    const t3 = await evaluate(`(() => {
      const sum = Object.values(ROOM.summary.today).reduce((a, b) => a + b, 0);
      const strip = [...document.querySelectorAll('.today-provider')]
        .reduce((a, el) => a + Number(el.getAttribute('title').replace(/\\D/g, '')), 0);
      return { sum, strip, compactSum: compact(sum), header: document.querySelector('#topTokens b').textContent,
        scope: document.querySelector('#topTokenScope').textContent, tip: document.querySelector('#topTokens').dataset.tip,
        stripTip: document.querySelector('#todayTitle').dataset.tip };
    })()`);
    assert.equal(t3.strip, t3.sum, 'The Now Today strip adds up to the header total');
    assert.equal(t3.header, t3.compactSum, 'The header shows the T3 total');
    assert.equal(t3.scope.trim(), 'T3 tokens today');
    assert.match(t3.tip, /T3's own turn records/);
    assert.match(t3.stripTip, /same scope as the header total/);
    await load('demo', 'spend/overview');
    await spendReady();
    await waitVisible('#todayApps .apps-total');
    const tx = await evaluate(`(() => {
      const tok = (t) => t.reduce((a, b) => a + b, 0), d = S.days.days[0];
      return { live: S.live.today.tokens, liveOut: S.live.today.output, calls: S.live.today.calls,
        day: tok(d.total.t), dayOut: d.total.t[1], n: d.total.n, dayW: d.total.w,
        apps: Object.values(d.apps).reduce((a, u) => a + tok(u.t), 0),
        weekTok: tok(S.days.week.at(-1).total.t), weekW: S.days.week.at(-1).total.w, monthW: S.days.month.at(-1).w,
        readout: document.querySelector('#readout .din').textContent, readoutTip: document.querySelector('#readout [data-tip]').dataset.tip,
        appsTotal: document.querySelector('#todayApps .apps-total b').textContent, compactDay: compact(tok(d.total.t)) };
    })()`);
    assert.equal(tx.live, tx.day, 'The readout and Days count the same transcript tokens');
    assert.equal(tx.liveOut, tx.dayOut, 'The readout and Days count the same output tokens');
    assert.equal(tx.calls, tx.n, 'The readout and Days count the same requests');
    assert.equal(tx.apps, tx.day, 'Today by app adds up to the day');
    assert.equal(tx.weekTok, tx.day, 'The week strip today matches the day');
    assert.equal(tx.weekW, tx.dayW, 'The week strip weight today matches the day');
    assert.equal(tx.monthW, tx.dayW, 'The 30-day strip today matches the day');
    assert.equal(tx.readout, tx.compactDay);
    assert.equal(tx.appsTotal, tx.compactDay);
    assert.match(tx.readoutTip, /including sessions outside T3/);
    await openSpendTab('#/spend/days');
    const daysCell = await dom(() => {
      const row = all('#days .cmpt tbody tr').find((tr) => tr.cells[0].textContent.startsWith('All tokens'));
      return { value: row.cells[1].firstChild.textContent, tip: row.cells[0].dataset.tip, scope: q('#days .scope')?.textContent || '' };
    });
    assert.equal(daysCell.value, tx.compactDay, 'Days All tokens matches the readout');
    assert.match(daysCell.tip, /same scope as the Overview total and the Ledger/);
    assert.match(daysCell.scope, /Token rows count Claude Code and Codex transcripts/);
    await openSpendTab('#/spend/ledger');
    const ledger = await dom(() => [...q('#ledger tfoot tr').cells].map((cell) => cell.textContent.trim()));
    assert.equal(ledger[1], tx.n.toLocaleString('en-US'), 'Ledger requests match');
    assert.equal(ledger[5], await evaluate(`compact(${tx.dayOut})`), 'Ledger output matches');
  });

  await check('Unknown views, Spend tabs, PR filters and projects say what is shown', async () => {
    await size(...sizes[0]);
    await load('demo', 'spend/nope');
    assert.equal(await text('#routeNoticeText'), 'Unknown Spend tab "nope", showing Overview.');
    assert.equal(await evaluate('location.hash'), '#/spend/overview');
    assert.equal(await attr('#spend-tab-overview', 'aria-selected'), 'true');
    assert.equal(await evaluate('document.documentElement.scrollHeight'), 900, 'Spend with the notice still fits');
    await openSpendTab('#/spend/live');
    assert.ok(!(await visible('#routeNotice')), 'A real route clears the notice');
    for (const [hash, route, notice, canonical] of [
      ['#/nope', 'now', 'Unknown view "nope", showing Now.', '#/now'],
      ['#/prs?state=nope', 'prs', 'Unknown pull request filter "nope", showing all.', '#/prs'],
    ]) {
      await evaluate(`location.hash = ${JSON.stringify(hash)}`);
      await routeIs(route);
      await until(async () => (await text('#routeNoticeText')) === notice, `${hash} notice`);
      assert.equal(await evaluate('location.hash'), canonical);
    }
    await click('#routeNoticeClose', async () => !(await visible('#routeNotice')), 'route notice dismisses');
    await evaluate(`location.hash = '#/now?project=nope'`);
    await routeIs('now');
    await until(async () => /Unknown project "nope"/.test(await text('#runningProjects')), 'unknown project message');
    assert.ok(!/No agents are working/.test(await text('#runningProjects')));
  });

  await check('Spend Live keeps context, today and last active at phone width', async () => {
    await size(...sizes[2]);
    await load('demo', 'spend/live');
    await spendReady();
    const id = await evaluate('S.live.threads.find((t) => t.ctx && t.ctx.max > 0 && t.today.n).id');
    const meta = `#board [data-thread=${JSON.stringify(id)}] .rowmeta`;
    await waitVisible(meta);
    assert.match(await text(meta), /^[\d.]+[KMB]? output today, [\d.]+[KMB]? in all, ctx \d+%, last active .+/);
    assert.match(await text('#outsideChip'), /^\+\d+ outside T3, [\d.]+[KMB]? output today$/);
    await click('#outsideChip', async () => (await evaluate('document.activeElement?.id')) === 'outsideLabel',
      'the outside chip jumps to sessions outside T3');
    await size(...sizes[0]);
    await frames();
    assert.ok(!(await visible(meta)), 'Wide rows keep their own columns');
    assert.equal(await dom(() => all('.board-head span').at(-1).textContent), 'Last active');
  });

  await check('Days comparison stacks into cards at phone width', async () => {
    await size(...sizes[2]);
    await load('demo', 'spend/days');
    await spendReady();
    await waitVisible('#days .cmpt tbody tr');
    const layout = await dom(() => {
      const wrap = q('#days .cmpwrap'), row = q('#days .cmpt tbody tr');
      return { over: wrap.scrollWidth - wrap.clientWidth, display: getComputedStyle(row).display,
        label: getComputedStyle(row.cells[1], '::before').content, right: row.cells[3].getBoundingClientRect().right,
        bodyRight: q('#spendBody').getBoundingClientRect().right };
    });
    assert.ok(layout.over <= 1, `Days comparison overflows by ${layout.over}px`);
    assert.equal(layout.display, 'grid');
    assert.match(layout.label, /Today/);
    assert.ok(layout.right <= layout.bodyRight + 1, 'The third day stays inside the panel');
    assert.match(await text('#days .mixkey'), /Opus/);
  });

  await check('Diet tip names open the thread drill-down', async () => {
    await size(...sizes[0]);
    await load('demo', 'spend/diet');
    await spendReady();
    const name = '#diet .tipthread';
    await waitVisible(name);
    const title = await text(name);
    assert.equal(await attr(name, 'tabindex'), '0');
    await click(name, async () => (await text('#drillTitle')) === title, 'Diet thread name opens its drill-down');
    await click('#drillClose', async () => !(await visible('#drill')), 'drill-down closes');
    await dom((selector) => q(selector).focus(), name);
    await key('Enter', 13);
    await until(async () => (await text('#drillTitle')) === title, 'Enter on a thread name opens its drill-down');
    await key('Escape', 27);
    await until(async () => !(await visible('#drill')), 'Escape closes the drill-down');
  });

  await check('PR state filters, the external link and the missing state', async () => {
    await size(...sizes[0]);
    await load('demo', 'prs');
    await routeReady('prs');
    const rows = () => count('#prsPage .prs-row');
    const total = await rows();
    let sum = 0;
    for (const state of ['open', 'merged', 'closed', 'unavailable']) {
      const chip = `#prsFilter [data-pr-filter="${state}"]`;
      const n = Number(await text(`${chip} .num`));
      sum += n;
      await click(chip, async () => (await attr(chip, 'aria-pressed')) === 'true' && (await rows()) === n, `${state} PR filter`);
      assert.equal(await evaluate('location.hash'), `#/prs?state=${state}`);
    }
    assert.equal(sum, total, 'The four state filters cover every demo PR');
    const unavailable = '#prsPage .prs-state[data-tip]';
    assert.equal(await text(unavailable), 'State unavailable');
    assert.match(await attr(unavailable, 'data-tip'), /without an open, merged or closed state/);
    await click('#prsFilter [data-pr-filter="all"]', async () => (await rows()) === total, 'all PRs again');
    const looks = await dom(() => {
      const ext = q('#prsPage a.pr-ext[data-pr-url]'), agent = q('#prsPage a[data-pr-agent]');
      return { extBorder: getComputedStyle(ext).borderTopStyle, agentBorder: getComputedStyle(agent).borderTopStyle,
        mark: !!ext.querySelector('svg'), name: ext.textContent.replace(/\s+/g, ' ').trim() };
    });
    assert.equal(looks.extBorder, 'solid');
    assert.equal(looks.agentBorder, 'none');
    assert.ok(looks.mark, 'The PR link carries an external-link mark');
    assert.match(looks.name, /^Open PR #\d+, opens in a new tab$/);
    assert.ok((await count('#prsPage .prs-agent')) > 0, 'Rows say what the linked agent is doing, with its clock');
  });

  await check('The theme button names its action and states the current theme', async () => {
    await size(...sizes[0]);
    await load('demo', '', 'dark');
    assert.equal(await text('#themeBtn'), 'Switch to light');
    assert.equal(await text('#themeState'), 'The dark theme is on.');
    assert.equal(await attr('#themeBtn', 'aria-describedby'), 'themeState');
    await click('#themeBtn', async () => (await attr('html', 'data-theme')) === 'light' &&
      (await text('#themeBtn')) === 'Switch to dark', 'the theme switches and the button relabels');
    assert.equal(await text('#themeState'), 'The light theme is on.');
    await click('#themeBtn', async () => (await attr('html', 'data-theme')) === 'dark', 'back to dark');
    await size(...sizes[2]);
    await frames();
    assert.notEqual(await dom(() => getComputedStyle(q('#themeBtn .theme-txt')).clipPath), 'none', 'Phones show the icon only');
    assert.equal(await text('#themeBtn'), 'Switch to light', 'The accessible name stays');
  });

  await check('Copy today explains a failure and offers the text, selected', async () => {
    await size(...sizes[0]);
    await load('demo', 'spend/days');
    await spendReady();
    await evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async () => { throw new DOMException('Denied', 'NotAllowedError'); } } }); document.execCommand = () => false; true`);
    await click('[data-copy="0"]', () => visible('#copyFail textarea'), 'copy failure shows the text');
    assert.match(await text('#copyFail [role="status"]'), /blocked clipboard access.*Ctrl\+C/);
    assert.equal(await evaluate(`(() => { const ta = document.querySelector('#copyFail textarea');
      return document.activeElement === ta && ta.selectionStart === 0 && ta.selectionEnd === ta.value.length && ta.value === standupText(0); })()`), true);
    await click('#copyFail [data-copy-close]', async () => !(await visible('#copyFail')), 'the copy fallback closes');
  });

  await check('The 5-hour plate notes when rounded shares miss 100%', async () => {
    await size(...sizes[0]);
    await load('demo', 'spend/overview');
    await spendReady();
    const note = await evaluate(`(() => {
      const live = S.live;
      try {
        S.live = { ...live, window: { ...live.window, by_family: [74e6, 32e6, 12e6, 6e6], used: 124e6 } };
        renderWindow();
        return document.querySelector('#window .legend .muted')?.textContent || '';
      } finally { S.live = live; renderWindow(); }
    })()`);
    assert.equal(note, 'rounded, adds up to 101%');
  });

  await check('Spend keeps the read-only and health line on every tab', async () => {
    for (const viewport of [sizes[0], sizes[2]]) {
      await size(...viewport);
      await load('demo', 'spend');
      await spendReady();
      for (const hash of await spendTabs()) {
        await openSpendTab(hash);
        assert.ok(await visible('#foot'), `${hash} shows the health line`);
        assert.match(await text('#foot'), /^Read-only\./);
      }
    }
  });

  await check('Browser Back across Now, Agents, Spend tabs, PRs and Board', async () => {
    await size(...sizes[0]);
    await load('demo');
    const nowHash = await evaluate('location.hash');
    await openRoute('agents');
    await openRoute('spend', spendReady);
    const spendHash = await evaluate('location.hash');
    const spendTab = (await spendTabs()).find((hash) => hash !== spendHash);
    assert.ok(spendTab, 'Spend has another tab to visit');
    await openSpendTab(spendTab);
    await openRoute('prs');
    await openRoute('board');
    for (const hash of ['#/prs', spendTab, spendHash, '#/agents', nowHash]) {
      await backTo(hash);
      if (hash.startsWith('#/spend/')) await openSpendTab(hash);
    }
  });

  await check('Direct thread link and drill-down Back', async () => {
    await size(...sizes[0]);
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

  for (const route of Object.keys(pages).filter((name) => name !== 'spend')) {
    await check(`deep link #/${route}`, async () => {
      await load('demo', route);
      assert.equal(await evaluate('location.hash'), `#/${route}`);
    });
  }

  await check('Every Spend tab has a direct URL', async () => {
    await load('demo', 'spend');
    await spendReady();
    const tabs = await spendTabs();
    assert.ok(tabs.length >= 2, 'Spend has multiple direct tab links');
    for (const hash of tabs) {
      await load('demo', hash.slice(2));
      assert.equal(await evaluate('location.hash'), hash);
      await openSpendTab(hash);
    }
  });

  await check('PR rows link to the agent, the recorded PR and the T3 thread', async () => {
    const environment = 'check-control-room-environment';
    const helper = demo.tree.kids.find((node) => node.thread && node.project);
    const pr = fixturePr(demo.root_id, helper, demo.now);
    snapshotFixture = {
      state: encode({ ...state, live: { ...state.live, health: { ...state.live.health, t3_environment: environment } } }),
      lineage: encode({ ...demo, prs: [pr] }),
    };
    try {
      await size(...sizes[0]);
      await load('real', 'prs');
      const agentLink = '#prsPage a[data-pr-agent]';
      const prLink = '#prsPage a[data-pr-url]';
      const threadLink = '#prsPage a[data-pr-t3]';
      await waitVisible(agentLink);
      assert.ok((await text('#prsPage')).includes(pr.title), 'The recorded PR title is rendered');
      assert.equal(await attr(prLink, 'href'), pr.url);
      assert.equal(await attr(prLink, 'target'), '_blank');
      assert.ok((await attr(prLink, 'rel'))?.split(/\s+/).includes('noopener'));
      const threadHref = `t3code://threads/${environment}/${encodeURIComponent(helper.thread)}`;
      await waitVisible(threadLink);
      assert.equal(await attr(threadLink, 'href'), threadHref);
      await dom(() => document.addEventListener('click', (event) => {
        const link = event.target.closest('a[data-pr-url], a[data-pr-t3]');
        if (!link) return;
        event.preventDefault();
        document.body.dataset.checkedPrHref = link.getAttribute('href');
      }, true));
      await click(prLink, async () => (await attr('body', 'data-checked-pr-href')) === pr.url,
        'PR click targets the recorded URL');
      await click(threadLink, async () => (await attr('body', 'data-checked-pr-href')) === threadHref,
        'T3 click targets the recorded thread');
      await click(agentLink, async () => (await text('#agentSelectedTitle')) === helper.title &&
        await visible('#agentDetail'), 'PR agent link selects the linked thread');
      await routeIs('agents');
      const query = new URLSearchParams((await evaluate('location.hash')).split('?')[1]);
      assert.equal(query.get('family'), demo.root_id);
      assert.equal(query.get('agent'), helper.id);
      await backTo('#/prs');
      await waitVisible(agentLink);
    } finally {
      snapshotFixture = undefined;
    }
  });

  await check('Board window, phone stages, project lane and agent link', async () => {
    const project = 'Board controls fixture';
    const agents = demo.tree.kids.slice(0, 7).map((node) => ({ ...node, project }));
    const statuses = ['working', 'waiting', 'done', 'done', 'done', 'review', 'error'];
    const ages = [0, 0, 0, 2 * DAY, 8 * DAY, 0, 0];
    const cards = agents.map((agent, index) => fixtureCard(demo.root_id, agent, statuses[index], demo.now - ages[index]));
    cards[0].lead = 'Recorded lead';
    cards[1].lead = project;
    cards.push({ ...cards[6], id: 'earlier-error', title: 'Earlier error', error_at: demo.now - 2 * DAY },
      { ...cards[6], id: 'older-error', title: 'Older error', error_at: demo.now - 8 * DAY });
    fixture = encode({ ...demo, cards });
    try {
      await size(...sizes[2]);
      await load('demo', 'board');
      const lane = `#boardLanes [data-board-lane][data-project="${project}"]`;
      const laneCards = `#boardLanes [data-project="${project}"] [data-board-card]`;
      const stage = (name) => `#boardPage button[data-board-stage="${name}"]:not([data-board-more])`;
      const windowButton = (name) => `#boardPage [data-board-window="${name}"]`;
      const visibleCardTitles = () => dom((selector) => all(selector).filter(visible).map((card) => card.title), laneCards);
      const titlesMatch = async (expected) => JSON.stringify(await visibleCardTitles()) === JSON.stringify(expected);
      await waitVisible(lane);
      await until(() => titlesMatch([agents[0].title]), 'Today starts with the Working stage');
      assert.equal(await attr(windowButton('today'), 'aria-pressed'), 'true');
      assert.equal(await attr(stage('working'), 'aria-pressed'), 'true');
      assert.equal(await text(`${laneCards} .board-lead`), 'Recorded lead');
      assert.equal(await text('#boardWindowLabel'), 'Show');
      await click(stage('waiting'), async () => (await attr(stage('waiting'), 'aria-pressed')) === 'true' &&
        await titlesMatch([agents[1].title]), 'phone Waiting stage shows its card');
      assert.equal(await count(`${laneCards} .board-lead`), 0, 'The project name stays in the lane heading');
      await click(lane, () => titlesMatch([]), 'project lane collapses its cards');
      await click(lane, () => titlesMatch([agents[1].title]), 'project lane reopens with its cards');
      await click(stage('review'), async () => (await attr(stage('review'), 'aria-pressed')) === 'true' &&
        await titlesMatch([agents[5].title]), 'phone Review stage shows its card');
      await click(stage('error'), async () => (await attr(stage('error'), 'aria-pressed')) === 'true' &&
        await titlesMatch([agents[6].title]), 'phone Error stage shows its card');
      await click(windowButton('week'), () => titlesMatch([agents[6].title, 'Earlier error']), 'Seven days includes only errors in its range');
      await click(windowButton('today'), () => titlesMatch([agents[6].title]), 'Today filters errors by their failure time');
      assert.equal(await dom((selector) => {
        const card = all(selector).find(visible);
        card.focus({ preventScroll: true });
        const original = BOARD.data;
        const cards = original.cards.map((item) => item.id === card.dataset.boardCard
          ? { ...item, failure: 'usage_limit' } : item);
        drawControlBoard({ ...original, cards });
        return card === all(selector).find(visible) && card === document.activeElement &&
          card.querySelector('.board-card-reason')?.textContent === 'Usage limit reached';
      }, laneCards), true, 'Board updates a visible error reason without replacing or blurring its card');
      await click(stage('done'), async () => (await attr(stage('done'), 'aria-pressed')) === 'true' &&
        await titlesMatch([agents[2].title]), 'Today shows only the finished card from today');
      await click(windowButton('week'), async () => (await attr(windowButton('week'), 'aria-pressed')) === 'true' &&
        await titlesMatch([agents[2].title, agents[3].title]), 'Seven days includes a two-day-old card');
      await click(windowButton('today'), async () => (await attr(windowButton('today'), 'aria-pressed')) === 'true' &&
        await titlesMatch([agents[2].title]), 'Today hides the two-day-old card again');
      await click(stage('working'), () => titlesMatch([agents[0].title]), 'phone returns to Working');
      const card = `${laneCards}[title=${JSON.stringify(agents[0].title)}]`;
      await click(card, async () => await visible('#agentSelectedTitle') &&
        (await text('#agentSelectedTitle')) === agents[0].title, 'Board card opens the linked agent');
      await routeIs('agents');
      await backTo('#/board');
      await waitVisible(lane);
      await size(...sizes[0]);
      await frames();
      await dom((selector) => q(selector).focus({ preventScroll: true }), card);
      await key('Enter', 13);
      await routeIs('agents');
      await until(() => evaluate('document.activeElement.id === "agentSelectedTitle"'), 'Agent heading receives desktop keyboard focus')
        .catch(async (error) => {
          const detail = await evaluate('JSON.stringify({ focus: document.activeElement.id, hash: location.hash, sheet: SHEET.matches, origin: ROOM.agentOrigin?.href })');
          throw new Error(`${error.message} ${detail}`);
        });
      await backTo('#/board');
      assert.equal(await dom((selector) => document.activeElement === q(selector), card), true, 'Back restores focus to the Board card');
    } finally {
      fixture = undefined;
    }
  });

  await check('Board separators and empty cells stay aligned while scrolling', async () => {
    fixture = syntheticBody;
    try {
      for (const viewport of sizes) {
        await size(...viewport);
        await load('synthetic', 'board');
        await waitVisible(boardCards);
        const layout = await dom(() => {
          const scroller = q('#boardLanes');
          const header = q('.board-colheads');
          const lane = q('.board-lane[open] .board-cells');
          const cells = [...lane.children].filter(visible);
          const scrollerTop = scroller.getBoundingClientRect().top;
          scroller.scrollTop = 75;
          const rects = [...header.children].map((el) => el.getBoundingClientRect());
          const near = (a, b) => Math.abs(a - b) <= 0.5;
          const edges = cells.every((cell, i) => {
            const rect = cell.getBoundingClientRect(), head = rects[i];
            const empty = cell.querySelector('.board-cell-empty');
            const inset = (el) => parseFloat(getComputedStyle(el).paddingLeft) + parseFloat(getComputedStyle(el).borderLeftWidth);
            return near(rect.left, head.left) && near(rect.width, head.width) &&
              near(rect.bottom, lane.getBoundingClientRect().bottom) &&
              (!empty || near(empty.getBoundingClientRect().left, head.left + inset(header.children[i])));
          });
          const mobile = cells.length === 1 && !visible(header);
          return mobile ? {
            mobile, aligned: near(cells[0].getBoundingClientRect().width, lane.clientWidth),
            separators: getComputedStyle(lane).borderTopWidth === '2px' && getComputedStyle(cells[0]).borderLeftWidth === '0px',
          } : {
            mobile, aligned: edges, sticky: scroller.scrollTop > 0 && near(header.getBoundingClientRect().top, scrollerTop),
            separators: cells.slice(1).every((cell) => getComputedStyle(cell).borderLeftWidth === '2px'),
          };
        });
        assert.ok(layout.aligned && layout.separators && (layout.mobile || layout.sticky),
          `${viewport.join('x')} Board layout ${JSON.stringify(layout)}`);
      }
    } finally {
      fixture = undefined;
    }
  });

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
      lineageMiss.body = encode({ ...demo, ...tiny });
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
      assert.equal(await dom((index) => document.activeElement === all('#agentDetail [data-agent-sibling]')[index], before),
        true, 'Show more focuses the first new helper in the sheet');
      await click('#agentVeil', async () => !(await visible('#closeAgent')), 'tapping outside closes agent details', { yFraction: 0.08 });
    } finally {
      fixture = undefined;
    }
  });

  for (const mode of ['real', 'tiny', 'demo', 'synthetic']) {
    fixture = { tiny: tinyBody, synthetic: syntheticBody }[mode];
    for (const viewport of sizes) {
      await check(`${mode} ${viewport.join('x')} measurement`, async () => {
        await size(...viewport);
        const requestsBefore = intercepted;
        const layoutErrors = [];
        const measure = async (...args) => {
          const before = report.metrics.length;
          try {
            await metric(mode, viewport, ...args);
          } catch (error) {
            layoutErrors.push(`${args[0]}: ${error.message}`);
          }
          return report.metrics.length > before ? report.metrics.at(-1) : null;
        };
        await load(mode);
        await measure('now', 'now');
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
        const running = await measure('running', 'agents', runningClick, capacity);
        if (running) {
          running.listReadyMs = initialRender?.renderMs ?? null;
          running.listRenderMs = runningCpu ? round(runningCpu.ms) : null;
        }
        if (await visible('#closeAgent')) await closeAgent();
        await switchView('history');
        const historyRender = report.clicks.at(-1);
        const historyCpu = await evaluate('agentRenderSamples.at(-1) || null');
        const historyClick = await count(`${agentRows}:not([aria-selected="true"])`) ? await openAgent() : historyRender;
        const history = await measure('history', 'agents', historyClick, capacity);
        if (history) {
          history.listReadyMs = historyRender?.renderMs ?? null;
          history.listRenderMs = historyCpu ? round(historyCpu.ms) : null;
        }
        if (await visible('#closeAgent')) await closeAgent();
        if (mode === 'synthetic') {
          await search('Synthetic agent 1999', async () =>
            (await count(agentRows)) === 1 && /Synthetic agent 1999/.test(await text('#agentList')));
          await search('', async () => (await count(agentRows)) > 1);
        }
        const spendClick = await openRoute('spend', spendReady);
        const tabs = await spendTabs();
        assert.ok(tabs.length >= 2, 'The measurement covers multiple Spend tabs');
        await measure('spend', 'spend', spendClick);
        for (const hash of tabs) {
          await measure(hash.slice(2), 'spend', await openSpendTab(hash) || spendClick);
        }
        const prsClick = await openRoute('prs', () => routeReady('prs'));
        await measure('prs', 'prs', prsClick);
        const boardClick = await openRoute('board', () => routeReady('board'));
        await measure('board', 'board', boardClick, null, { tiny: 2, synthetic: synthetic.cards.length }[mode]);
        if (mode === 'synthetic') {
          const counts = '#boardLanes [data-board-lane][data-project="Synthetic board project"] .board-lane-counts';
          assert.match(await text(counts), /\b(?:2000|2,000)\b/, 'Board represents all 2,000 synthetic cards');
        }
        assert.deepEqual(layoutErrors, [], 'Every measured route and tab fits its viewport');
      });
    }
  }
  fixture = undefined;

  const shots = [
    ['1440x900-dark-now', sizes[0], {}],
    ['1440x900-dark-agents-running', sizes[0], { route: 'agents' }],
    ['1440x900-dark-agents-history', sizes[0], { route: 'agents', view: 'history' }],
    ['1440x900-dark-spend', sizes[0], { route: 'spend' }],
    ['1440x900-dark-prs', sizes[0], { route: 'prs' }],
    ['1440x900-dark-board', sizes[0], { route: 'board' }],
    ['420x844-dark-now', [420, 844], {}],
    ['390x844-dark-agents-sheet', sizes[2], { route: 'agents', detail: true }],
    ['390x844-dark-board', sizes[2], { route: 'board' }],
    ['1280x800-light-now', sizes[1], { theme: 'light' }],
    ['1280x800-light-prs', sizes[1], { route: 'prs', theme: 'light' }],
    ['1440x900-light-board', sizes[0], { route: 'board', theme: 'light' }],
    ['1440-dark-sidebar', sizes[0], { crop: '#roomRail' }],
    ['1440-light-sidebar', sizes[0], { crop: '#roomRail', theme: 'light' }],
    ['1000-dark-compact-rail', [1000, 800], { crop: '#roomRail' }],
    ['390-dark-phone-top-bar', sizes[2], { crop: '#roomTop' }],
  ];
  for (const [name, viewport, options] of shots) {
    await check(`screenshot ${name}`, () => screenshot(name, viewport, options));
  }
  let captureTabs = [];
  await check('Discover Spend tabs for screenshots', async () => {
    await size(...sizes[0]);
    await load('real', 'spend');
    await spendReady();
    captureTabs = await spendTabs();
    assert.ok(captureTabs.length >= 2, 'Multiple Spend tabs are available to capture');
  });
  for (const hash of captureTabs) {
    const route = hash.slice(2);
    const name = `1440x900-dark-${route.replace(/[^a-z0-9-]+/gi, '-')}`;
    await check(`screenshot ${name}`, () => screenshot(name, sizes[0], { route }));
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    edge: { type: 'string' }, out: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('Usage: node tools/check-control-room.mjs [--out DIRECTORY] [--edge EDGE_EXE] [--port PORT]');
    console.log(`Requires Node 22+, Edge and a running control room at ${origin}.`);
    console.log('Outputs report.json and real PNG screenshots. A failed check exits nonzero.');
    return;
  }
  const appPort = values.port ? Number(values.port) : 17317;
  assert.ok(Number.isInteger(appPort) && (appPort === 17317 || appPort >= 17410 && appPort <= 65535),
    'Pass the preview port 17317 or an isolated port starting at 17410');
  origin = `http://127.0.0.1:${appPort}`;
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
    assert.ok(port >= 1024 && port <= 65535 && ![7317, 17317, appPort].includes(port), 'Unexpected DevTools port');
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

#!/usr/bin/env node
// Real clicks in a headless Edge, Chrome or Chromium. Node 22+. Run against an
// already-started WAMT on this machine (127.0.0.1:17317 unless told otherwise).
// --demo runs the checks that need only the demo fixtures, as CI does.
// See docs/development.md.
// The old lineage plate filter, fold/open and card/map jump checks are retired
// with that UI. Keep the feed filter and horizontal layout coverage.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

let origin = 'http://127.0.0.1:17317';
let demoRun = false;
let docsRun = false;
let walkRun = false;
let outOfTime = false;
let context = '';
const lineagePath = '/assets/demo/lineage.json';
const demoStatePath = '/assets/demo/state.json';
const sizes = [[1440, 900], [1280, 800], [390, 844]];
// --viewport narrows the layout measurements and screenshots; interaction
// checks keep the size each one was written for.
let viewports = sizes;
const pages = { now: '#nowPage', agents: '#agentsPage', spend: '#spendPage', prs: '#prsPage', board: '#boardPage' };
const agentRows = '#agentList [data-agent-row]';
const boardCards = '#boardLanes [data-board-card]';
const spendLinks = '#spendPage a[href^="#/spend/"]';
const viewButton = (view) => `[data-agent-view="${view}"]`;
const nav = (route) => `.room-nav a[data-route="${route}"], .room-nav a[href="#/${route}"]`;
const report = { checks: [], clicks: [], metrics: [], screenshots: [], warnings: [] };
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

function browserPath(explicit) {
  const chosen = explicit || process.env.WAMT_BROWSER || process.env.EDGE_PATH;
  if (chosen) return chosen;
  const windows = process.platform === 'win32';
  const installs = windows ? [['Microsoft', 'Edge'], ['Google', 'Chrome']].flatMap(([vendor, app]) =>
    [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean)
      .map((root) => join(root, vendor, app, 'Application', app === 'Edge' ? 'msedge.exe' : 'chrome.exe'))) : [];
  const names = windows ? ['msedge.exe', 'chrome.exe'] : ['google-chrome', 'chromium', 'chromium-browser'];
  const onPath = names.flatMap((name) =>
    (process.env.PATH || '').split(delimiter).filter(Boolean).map((dir) => join(dir, name)));
  const found = [...installs, ...onPath].find(existsSync);
  assert.ok(found, 'No Edge, Chrome or Chromium found. Pass --browser PATH or set WAMT_BROWSER.');
  return found;
}

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function kill(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

// Every Edge or Chrome process of a run names its own profile folder on the command line.
function profileProcesses(profile) {
  const { stdout } = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:WAMT_CHECK_PROFILE) } | ForEach-Object { $_.ProcessId }',
  ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, WAMT_CHECK_PROFILE: profile } });
  return (stdout || '').split(/\s+/).filter(Boolean).map(Number).filter(running);
}

async function stopBrowser(browser, session, profile) {
  if (!browser.pid) return;
  const pids = new Set([browser.pid]);
  let main = browser.pid;
  if (session?.socket.readyState === WebSocket.OPEN) {
    try {
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      for (const { id, type } of processInfo) {
        pids.add(id);
        if (type === 'browser') main = id;
      }
    } catch (error) {
      console.error(`Could not list the browser processes: ${error.message}`);
    }
  }
  if (process.platform === 'win32') {
    // Edge can take a minute to honour Browser.close and may have handed over to
    // a second process. Ending the main process first stops it from replacing
    // the helpers ended after it, including the crash handler CDP does not list.
    for (const pid of new Set([main, browser.pid])) kill(pid);
    await until(() => {
      const left = profileProcesses(profile);
      left.forEach(kill);
      return left.length === 0;
    }, 'the browser processes to stop', 30_000);
    return;
  }
  if (session?.socket.readyState === WebSocket.OPEN) await session.send('Browser.close').catch(() => {});
  await until(() => !running(main), 'the browser to close', 5000).catch(() => {});
  pids.forEach(kill);
  await until(() => [...pids].every((pid) => !running(pid)), `browser processes ${[...pids].join(', ')} to stop`, 5000);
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
      for (const request of this.pending.values()) request.reject(new Error('Browser CDP disconnected'));
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    try {
      await until(() => socket.readyState !== WebSocket.CONNECTING, 'browser CDP socket', 5000);
      assert.equal(socket.readyState, WebSocket.OPEN, 'Could not open browser CDP socket');
      return new Cdp(socket);
    } catch (error) {
      socket.close();
      throw error;
    }
  }

  async send(method, params = {}) {
    assert.equal(this.socket.readyState, WebSocket.OPEN, `Browser disconnected before ${method}`);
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
  // A demo run answers the live API from fixtures, so it can never read, or
  // screenshot, whatever the server behind it knows.
  const liveFixtures = {};
  const liveReads = [];
  let livePage = false;
  const loaded = new Set();
  // While set, the first data requests wait, so the loading state can be read.
  let holdData = false;
  const heldRequests = [];

  cdp.events.set('Page.lifecycleEvent', ({ name, loaderId }) => {
    if (name === 'load') loaded.add(loaderId);
  });
  cdp.events.set('Fetch.requestPaused', ({ requestId, request }) => {
    const url = new URL(request.url);
    if (holdData && url.origin === origin && [demoStatePath, lineagePath].includes(url.pathname)) {
      heldRequests.push(requestId);
      return;
    }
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
      } else if (demoRun && (url.pathname.startsWith('/api/') || url.pathname === '/events')) {
        // A page that is not a demo asks once whether control mode is on. A demo never may.
        body = livePage && url.pathname === '/api/control' ? encode({ mode: 'off' }) : liveFixtures[url.pathname];
        if (!body) {
          liveReads.push(url.pathname);
          body = encode({});
          responseCode = 404;
        }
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
  await send('Page.setLifecycleEventsEnabled', { enabled: true });
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  const watched = demoRun ? [demoStatePath, lineagePath, '/api/', '/events']
    : [demoStatePath, lineagePath, '/api/lineage', '/api/state'];
  await send('Fetch.enable', { patterns: watched.map((path) => ({ urlPattern: `${origin}${path}*` })) });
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
    // Explanations that only a mouse can open. Outside charts a word is itself a
    // stop, sits in a row that is one, or names what says the same words. A chart
    // has its point in words beside it.
    const unreachableTips = (root) => {
      const say = (tip) => tip.replace(/<br>/g, ' ').replace(/<\\/?b>/g, '').replace(/\\s+/g, ' ').trim();
      const name = (el) => (el.id ? '#' + el.id : el.className?.baseVal ?? el.className) + ' "' + el.textContent.trim().slice(0, 30) + '"';
      const found = new Set();
      for (const el of root.querySelectorAll('[data-tip]')) {
        if (!visible(el) || !el.dataset.tip) continue;
        const chart = el.closest('[data-chart]')?.dataset.chart;
        if (chart) {
          if (!all('[data-chart-text]').some((words) => words.dataset.chartText === chart && visible(words) && /\\d/.test(words.textContent))) found.add('chart ' + chart);
          continue;
        }
        const stop = el.closest('[data-tip-focus]');
        if (stop && stop.tabIndex >= 0 && (stop === el || stop.dataset.thread)) continue;
        const by = all('[data-explains]').find((item) => item.dataset.explains === el.dataset.tipIn);
        if (!by || !visible(by) || by.tabIndex < 0 || !say(by.dataset.tip).includes(say(el.dataset.tip))) found.add(name(el));
      }
      return [...found];
    };
    return (${fn})(...${JSON.stringify(args)});
  })()`);
  const visible = (selector) => dom((sel) => visible(q(sel)), selector);
  const attr = (selector, attribute) => dom((sel, name) => q(sel)?.getAttribute(name), selector, attribute);
  const count = (selector) => dom((sel) => all(sel).filter(visible).length, selector);
  const value = (selector) => dom((sel) => q(sel)?.value, selector);
  const text = (selector) => dom((sel) => q(sel)?.textContent?.trim(), selector);
  const html = (selector) => dom((sel) => q(sel)?.innerHTML, selector);
  // The header counts request cards plus alert rows. These fixtures swap the
  // requests while the demo's own rules keep matching, so leave the rows out.
  const requestCount = () => dom(() => String(Number(q('#topAttention b').textContent) - all('#ruleAlerts > li').length));
  const waitVisible = (selector) => until(() => visible(selector), `visible element ${selector}`);
  const frames = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const hrefSelector = (href) => `a[href=${JSON.stringify(href)}]`;

  async function check(name, action) {
    if (outOfTime) return;
    context = name;
    const started = performance.now();
    let failure;
    try {
      await action();
    } catch (error) {
      failure = error.message;
    }
    if (outOfTime) return;
    const entry = { name, pass: failure === undefined, ms: round(performance.now() - started) };
    if (entry.pass) {
      console.log(`PASS ${name}`);
    } else {
      entry.error = failure;
      console.error(`FAIL ${name}: ${failure}`);
      await failureShot(name);
    }
    report.checks.push(entry);
  }

  // Checks that need T3 or transcript history cannot run on the fixtures.
  async function realOnly(name, action) {
    if (!demoRun) await check(name, action);
    else if (!outOfTime) report.checks.push({ name, skipped: 'needs real data' });
  }

  async function failureShot(name) {
    try {
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      const slug = name.replace(/[^a-z0-9]+/gi, '-').slice(0, 60);
      const path = join(outputDir, `failed-${report.checks.length + 1}-${slug}.png`);
      await writeFile(path, Buffer.from(data, 'base64'));
      report.screenshots.push(path);
    } catch (error) {
      console.error(`No failure screenshot: ${error.message}`);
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
    // Keep software rendering out of unrelated interaction and timing checks.
    // Pictures draw the final frame directly. Only the motion check needs the ease.
    if (mode === 'demo') params.set('snapshot', docsRun || walkRun ? 'paper' : '');
    for (const [name, val] of Object.entries(query)) {
      if (val === null) params.delete(name);
      else params.set(name, val);
    }
    const url = `${origin}/?${params}${route ? `#/${route}` : ''}`;
    // Force a new document so that a direct route cannot pass as hash navigation.
    await send('Page.navigate', { url: 'about:blank' });
    livePage = mode === 'real';
    const navigation = await send('Page.navigate', { url });
    assert.ok(!navigation.errorText, navigation.errorText);
    await until(() => loaded.has(navigation.loaderId), `the ${mode} document to load`, 20_000);
    assert.equal(await evaluate('location.origin'), origin);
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
    await until(changed, `${description} after clicking ${target}`);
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

  // A key that types a character, so the browser activates a focused button with it.
  async function press(name) {
    const keys = { Enter: ['Enter', 13, '\r'], Space: [' ', 32, ' '] };
    const [keyName, windowsVirtualKeyCode, text] = keys[name];
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: keyName, code: name, windowsVirtualKeyCode, text });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code: name, windowsVirtualKeyCode });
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
    if ((await attr(target, 'aria-selected')) === 'true') return;
    const previous = await html('#agentList');
    await click(target, async () => (await attr(target, 'aria-selected')) === 'true' &&
      (await html('#agentList')) !== previous, `${view} view selection and agent list change`);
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

  async function screenshot(name, viewport, { route = '', view, detail, theme = 'dark', crop, folders, rules } = {}) {
    const mode = demoRun ? 'demo' : 'real';
    await size(...viewport);
    await load(mode, route, theme, mode === 'demo' ? { snapshot: 'paper' } : {});
    await routeReady(routeName(route), mode);
    if (route.startsWith('spend/')) await openSpendTab('#/' + route);
    if (view) await switchView(view);
    if (folders) await showFolders(folders);
    if (rules) await click('#rulesBtn', () => visible('#rulesPanel'), 'alert rules open');
    if ((detail || route === 'agents') && await count(agentRows)) await openAgent();
    else await evaluate('window.scrollTo({ top: 0, behavior: "instant" })');
    await captureScreenshot(`${mode}-${name}`, viewport, crop);
  }

  async function pictureReady() {
    await evaluate('document.fonts.ready.then(() => true)');
    await frames();
    await until(() => dom(() => !q('[data-paper="drawing"]')), 'the sky to settle', 4000);
  }

  async function captureScreenshot(name, viewport, crop) {
    await pictureReady();
    const clip = crop ? await dom((selector) => {
      const { left, top, right, bottom } = q(selector).getBoundingClientRect();
      const x = Math.floor(left), y = Math.floor(top);
      return { x, y, width: Math.ceil(right) - x, height: Math.ceil(bottom) - y, scale: 1 };
    }, crop) : undefined;
    const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, clip });
    const png = Buffer.from(data, 'base64');
    assert.equal(png.readUInt32BE(16), clip?.width ?? viewport[0], 'PNG width');
    assert.equal(png.readUInt32BE(20), clip?.height ?? viewport[1], 'PNG height');
    const path = join(outputDir, `${name}.png`);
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

  async function routeReady(route, mode = 'real') {
    if (route === 'agents') await agentsReady(mode);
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

  // What a reader meets on one screen: its lines in page order, and the numbers a review asks for.
  async function readView() {
    return dom(() => {
      const shown = (el) => visible(el) && !el.closest('[hidden], [inert], .vh, .room-sr, .attention-notice') &&
        !/inset\(50%\)/.test(getComputedStyle(el).clipPath);
      const root = [q('#drill:not([hidden]) .sheet'), all('.agents-page[data-sheet] .agent-detail').find(shown),
        all('.room-page').find(shown)].find(Boolean);
      const tidy = (value) => value.replace(/\s+/g, ' ').trim();
      const inline = (el) => /^inline|^contents$/.test(getComputedStyle(el).display);
      const lines = [], cut = new Set(), tiny = new Map();
      let block = null, line = '';
      const flush = () => { if (tidy(line)) lines.push(tidy(line)); line = ''; };
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode, el = node.parentElement;
        if (!tidy(node.data) || el.closest('script, style') || !shown(el)) continue;
        let near = el;
        while (near !== root && inline(near)) near = near.parentElement;
        if (near !== block) { flush(); block = near; }
        line += ' ' + node.data;
        const px = parseFloat(getComputedStyle(el).fontSize);
        if (px < 11) tiny.set(px, (tiny.get(px) || new Set()).add(tidy(node.data).slice(0, 18)));
        for (let box = el; box && box !== root; box = box.parentElement) {
          const style = getComputedStyle(box);
          if (style.overflowX === 'hidden' && box.scrollWidth > box.clientWidth + 1 && box.clientWidth > 1 &&
              (style.textOverflow === 'ellipsis' || style.webkitLineClamp !== 'none')) cut.add(tidy(box.textContent).slice(0, 60));
        }
      }
      flush();
      const scrollers = [root, ...root.querySelectorAll('*')].filter((el) => shown(el) &&
        /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1);
      const name = (el) => el.id ? '#' + el.id : '.' + [...el.classList].join('.');
      const controls = 'a[href], button, input, select, summary, [role="button"], [tabindex="0"]';
      const targets = [...root.querySelectorAll(controls)].filter(shown).map((el) => ({ el, box: el.getBoundingClientRect() }));
      const hints = [...root.querySelectorAll('[data-tip]')].filter((el) => shown(el) && el.dataset.tip);
      return {
        lines, cut: [...cut], tiny: [...tiny].map(([px, words]) => `${px}px ${[...words].slice(0, 4).join(' | ')}`),
        screens: scrollers.map((el) => `${name(el)} ${(el.scrollHeight / el.clientHeight).toFixed(1)}`),
        controls: targets.length, under44: targets.filter(({ box }) => box.height < 44 || box.width < 44).length,
        under32: targets.filter(({ box }) => box.height < 32).slice(0, 8)
          .map(({ el, box }) => `${tidy(el.getAttribute('aria-label') || el.textContent).slice(0, 22)} ${Math.round(box.width)}x${Math.round(box.height)}`),
        hints: hints.length, unreachable: unreachableTips(root).length,
      };
    });
  }

  // Folder states a server can report, as health fields over the demo data.
  const folderHealth = ({ claude = null, codex = null, t3 = null }) => ({
    claude_root_ok: !claude, claude_root_error: claude, codex_root_ok: !codex, codex_root_error: codex,
    t3: t3 ? 'down' : 'ok', t3_error: t3,
  });
  const showFolders = async (state) => {
    await evaluate(`onLive({ ...S.live, health: { ...S.live.health, ...${JSON.stringify(folderHealth(state))} } })`);
    await frames();
  };

  // Many pictures on one, small enough to look over in one go.
  async function reviewSheet(name, shots, columns, width) {
    const data = await dom(async (shots, columns, width) => {
      const pictures = await Promise.all(shots.map((shot) =>
        createImageBitmap(new Blob([Uint8Array.from(atob(shot), c => c.charCodeAt(0))], { type: 'image/webp' }))));
      const height = Math.round(width * pictures[0].height / pictures[0].width);
      const sheet = new OffscreenCanvas(columns * (width + 6), Math.ceil(shots.length / columns) * (height + 6));
      const ctx = sheet.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, sheet.width, sheet.height);
      ctx.imageSmoothingQuality = 'high';
      for (const [i, picture] of pictures.entries()) {
        ctx.drawImage(picture, i % columns * (width + 6), Math.floor(i / columns) * (height + 6), width, height);
      }
      for (const quality of [.85, .75, .65, .55, .4, .25]) {
        const blob = await sheet.convertToBlob({ type: 'image/webp', quality });
        if (blob.type !== 'image/webp' || blob.size >= 650000) continue;
        let text = '';
        for (const byte of new Uint8Array(await blob.arrayBuffer())) text += String.fromCharCode(byte);
        return btoa(text);
      }
      throw Error('Could not encode the sheet under 650 KB');
    }, shots, columns, width);
    const path = join(outputDir, name + '.webp');
    await writeFile(path, Buffer.from(data, 'base64'));
    report.screenshots.push(path);
  }

  async function walkViews() {
    const shots = [];
    const review = ['now', 'agents', 'spend-overview', 'prs', 'board'];
    // The page carries the chosen stage too, so name the button.
    const stage = (name) => () => click(`button[data-board-stage="${name}"]`,
      async () => (await attr(`button[data-board-stage="${name}"]`, 'aria-pressed')) === 'true', `${name} column`);
    const phone = ([width]) => width < 600;
    const stops = [
      ['now', 'now'],
      ['now-rules', 'now', () => click('#rulesBtn', () => visible('#rulesPanel'), 'alert rules open')],
      ['now-project', 'now?project=acme-web'],
      ['agents', 'agents'], ['agents-history', 'agents', () => switchView('history')], ['agents-open', 'agents', openAgent],
      ...['overview', 'live', 'days', 'when', 'diet', 'projects', 'ledger'].map((tab) => [`spend-${tab}`, `spend/${tab}`,
        tab === 'when' ? () => waitVisible('#when .when-peak') : undefined]),
      ['spend-week', 'spend/overview', () => dom(() => q('#weekBox').scrollIntoView({ block: 'end', behavior: 'instant' }))],
      ['drill-down', 'spend/diet', () => click('#diet .tipthread', () => visible('#drillTitle'), 'drill-down opens')],
      ...['now', 'agents', 'spend/live', 'prs', 'board'].map((route) => [`no-t3-${route.replace('/', '-')}`, route,
        () => showFolders({ t3: 'database file not found' })]),
      ['prs', 'prs'], ['board', 'board'],
      ['board-week', 'board', () => click('[data-board-window="week"]',
        async () => (await attr('[data-board-window="week"]', 'aria-selected')) === 'true', 'Seven days')],
      ...['working', 'review', 'done', 'error'].map((name) => [`board-${name}`, 'board', stage(name), phone]),
    ];
    for (const viewport of [sizes[0], [420, 844], sizes[2]]) {
      for (const theme of ['light', 'dark']) {
        for (const [name, route, prepare, only] of stops) {
          if (only && !only(viewport)) continue;
          const title = `${name} ${viewport[0]} ${theme}`;
          await check(`walk ${title}`, async () => {
            await size(...viewport);
            await load('demo', route, theme);
            await routeReady(routeName(route), 'demo');
            if (prepare) await prepare();
            await pictureReady();
            const view = await readView();
            report.walk ??= {};
            report.walk[title] = view;
            const { data } = await send('Page.captureScreenshot', { format: 'webp', quality: 80, fromSurface: true });
            if (viewport === sizes[2] && review.includes(name)) shots.push(data);
            const path = join(outputDir, `${title.replaceAll(' ', '-')}.webp`);
            await writeFile(path, Buffer.from(data, 'base64'));
            report.screenshots.push(path);
            assert.ok(view.lines.length, 'The view says something');
            // The words are the same in both themes, so print each width once.
            if (theme === 'dark') return;
            const { lines, ...measures } = view;
            console.log(`WALK ${title}\n${lines.map((line) => `  ${line}`).join('\n')}`);
            for (const [key, found] of Object.entries(measures)) console.log(`  = ${key}: ${Array.isArray(found) ? found.join('; ') || 'none' : found}`);
          });
        }
        if (viewport === sizes[2]) await check(`walk welcome 390 ${theme}`, async () => {
          await load('demo', '', theme, { welcome: '' });
          await waitVisible('#welcomeOpen');
          await pictureReady();
          const { data } = await send('Page.captureScreenshot', { format: 'webp', quality: 80, fromSurface: true });
          shots.push(data);
        });
      }
    }
    await check('Phone review sheet', () => {
      assert.equal(shots.length, 12);
      return reviewSheet('review-dash-phone', shots, 6, 260);
    });
    await check('Moments of the sky, on sample data', async () => {
      const moments = [];
      const take = async () => moments.push((await send('Page.captureScreenshot', { format: 'webp', quality: 80, fromSurface: true })).data);
      for (const theme of ['light', 'dark']) {
        await size(...sizes[0]);
        await load('demo', 'now', theme, { snapshot: null });
        await routeReady('now', 'demo');
        await pictureReady();
        await take();
        const kinds = { 'Agent starts':'start', 'Agent finishes':'finish', 'Needs you':'waiting',
          'A bite':'bite', 'Out of tokens':'out', 'Light returns':'light' };
        const buttons = await dom(() => all('#trySky button').map((el) => el.textContent));
        assert.deepEqual(buttons, Object.keys(kinds));
        const original = await attr('#sky', 'data-kind');
        for (const label of theme === 'light' ? buttons : ['Out of tokens']) {
          const kind = kinds[label];
          await dom((label) => all('#trySky button').find((el) => el.textContent === label).click(), label);
          await until(async () => await attr('#skyPicture', 'data-moment') === kind, label, 3000);
          await delay(kind === 'out' ? 600 : 800);
          await take();
          if (kind === 'out') {
            await until(() => dom(() => !!q('#skyPicture[data-moment="out"][data-black]')), 'the blackout', 2000);
            await take();
          }
          await until(() => dom(() => !SKY.preview && !!q('#skyPicture[data-paper="settled"]:not([data-moment]):not([data-black])')),
            label + ' to finish and settle', 5000);
          assert.equal(await attr('#sky', 'data-kind'), original);
        }
      }
      await load('demo', '', 'light', { welcome: '' });
      await waitVisible('#welcomeOpen');
      await pictureReady();
      await take();
      await reviewSheet('review-dash-wide', moments, 3, 640);
    });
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
  if (demoRun) Object.assign(liveFixtures, { '/api/state': encode(state), '/api/lineage': encode(demo) });

  // The README, guide and site pictures: demo data at twice the pixels, as WebP.
  if (docsRun) {
    const pictures = [['now', ''], ['agents', 'agents'], ['spend', 'spend/overview'], ['prs', 'prs'], ['board', 'board']]
      .map(([name, route]) => [name, sizes[0], route]).concat([['now-mobile', [420, 844], '']]);
    for (const [name, [width, height], route] of pictures) {
      for (const theme of ['light', 'dark']) {
        await check(`picture ${name}-${theme}`, async () => {
          await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: width < 600 });
          await load('demo', route, theme);
          await routeReady(routeName(route), 'demo');
          assert.ok(await visible('#demoTag'), 'The Demo tag shows');
          await pictureReady();
          const { data } = await send('Page.captureScreenshot', { format: 'webp', quality: 90, fromSurface: true });
          const picture = Buffer.from(data, 'base64');
          assert.equal(picture.toString('latin1', 8, 12), 'WEBP', 'Picture format');
          assert.ok(picture.length < 400_000, `${picture.length} bytes is over 400 KB`);
          const path = join(outputDir, `${name}-${theme}.webp`);
          await writeFile(path, picture);
          report.screenshots.push(path);
        });
      }
    }
    assert.equal(liveReads.length, 0, `Requested ${[...new Set(liveReads)].join(', ')}`);
    return;
  }

  // A UX review reads every view as a person would. This prints what each one says and
  // how it measures at desktop, companion and phone width, and saves a picture of each.
  if (walkRun) {
    await walkViews();
    assert.equal(liveReads.length, 0, `Requested ${[...new Set(liveReads)].join(', ')}`);
    return;
  }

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
      assert.equal(await requestCount(), '2');
      await dom((at) => onLive({ ...S.live, now: at }), demo.now + 60_000);
      await until(async () => !(await visible(ticket('Recent error'))) && await requestCount() === '1',
        'the recent error expires and the summary count follows');
      assert.ok(await visible(ticket('Long-standing request')), 'Waiting survives the same clock update');
    } finally {
      fixture = undefined;
    }
  });

  await check('A very deep path counts the levels it leaves out', async () => {
    const { path: _, ...sample } = demo.attention.find((node) => node.status === 'live');
    const entry = (id, title, edge, skipped) => ({ id, title, status: 'done', doing: 'done', edge, provider: 'codex', ...(skipped && { skipped }) });
    const root = entry('fixture-root', 'Main thread', 'root');
    const live = (id, title, path) => ({ ...sample, id, title, root_id: root.id, project: 'Fixture depth', edge: 'lineage', path });
    fixture = encode({ ...demo, projects: { 'Fixture depth': { last_activity: demo.now, working: 2, waiting: 0 } }, attention: [
      live('fixture-deep', 'Deep helper', [root, entry('fixture-lead', 'Deep lead', 'launched', 1), entry('fixture-near', 'Nearest helper', 'lineage', 9986)]),
      live('fixture-shallow', 'Shallow helper', [root, entry('fixture-mid', 'Middle helper', 'lineage')]),
    ] });
    try {
      await size(...sizes[0]);
      await load('demo');
      const rows = '#runningProjects .work-path a';
      await waitVisible(rows);
      const shown = await dom((selector) => all(selector).map((row) => [row.closest('.work-path').hasAttribute('data-work-lead'), row.title]), rows);
      assert.deepEqual(shown, [
        [true, 'Deep lead'],
        [false, 'Main thread / (1 more level) / Deep lead / (9,986 more levels) / Nearest helper / Deep helper'],
        [true, 'Main thread'],
        [false, 'Main thread / Middle helper / Shallow helper'],
      ], 'Deep rows group under their lead and name the hidden levels; ordinary paths read as before');
    } finally {
      fixture = undefined;
    }
  });

  await check('Needs-you menu opens with mouse and keyboard and closes with Escape, Tab and outside clicks', async () => {
    const sample = demo.attention.find((node) => node.status === 'waiting');
    const first = { ...sample, id: 'fixture-menu', title: 'Menu request', waiting_kind: 'approval', since: demo.now - 20_000 };
    const second = { ...sample, id: 'fixture-other', title: 'Other request', waiting_kind: 'question', since: demo.now - 10_000 };
    fixture = encode({ ...demo, attention: [first, second] });
    try {
      for (const viewport of [sizes[0], sizes[2]]) {
        await size(...viewport);
        await load('demo');
        const card = '#attentionTickets .attention-card[data-attention-id="fixture-menu"]';
        const trigger = `${card} .attention-more`;
        const item = `${card} [role="menuitem"]`;
        const dismiss = `${card} [data-dismiss-attention="fixture-menu"]`;
        await waitVisible(trigger);
        const shape = await dom((sel, cardSel) => {
          const button = q(sel);
          const menu = document.getElementById(button.getAttribute('aria-controls'));
          const open = q(`${cardSel} .attention-open`).getBoundingClientRect();
          const box = button.getBoundingClientRect();
          return { popup: button.getAttribute('aria-haspopup'), expanded: button.getAttribute('aria-expanded'),
            role: menu?.getAttribute('role'), inCard: !!menu?.closest(cardSel), position: menu && getComputedStyle(menu).position,
            name: button.getAttribute('aria-label'), width: box.width, height: box.height, openHeight: open.height };
        }, trigger, card);
        assert.deepEqual([shape.popup, shape.expanded, shape.role, shape.inCard, shape.position],
          ['menu', 'false', 'menu', true, 'absolute'], 'The more button controls an absolutely positioned menu');
        assert.equal(shape.name, 'More actions for Menu request');
        assert.ok(shape.width >= 32 && shape.height >= 32 && shape.openHeight >= 32, 'Menu and Open in T3 targets are at least 32px');
        const focusedItem = () => dom((sel) => document.activeElement?.matches(sel) ? document.activeElement.textContent.trim() : null, item);
        const isOpen = async () => await visible(dismiss) && (await attr(trigger, 'aria-expanded')) === 'true';
        const isClosed = async () => !(await visible(dismiss)) && (await attr(trigger, 'aria-expanded')) === 'false';
        const triggerFocused = () => dom((sel) => document.activeElement === q(sel), trigger);

        await click(trigger, isOpen, 'a mouse click opens the menu');
        assert.match(await focusedItem() || '', /^Show in Agents/, 'Opening moves focus to the first item');
        assert.ok(await dom((sel) => {
          const rect = q(sel).getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return q(sel).contains(hit);
        }, dismiss), 'Dismiss is on top and not clipped');
        await key('Escape', 27);
        await until(isClosed, 'Escape closes the menu');
        assert.ok(await triggerFocused(), 'Escape returns focus to the more button');

        await press('Enter');
        await until(isOpen, 'Enter opens the menu');
        assert.match(await focusedItem() || '', /^Show in Agents/);
        await key('ArrowDown', 40);
        assert.match(await focusedItem() || '', /^Dismiss/, 'ArrowDown moves to Dismiss');
        await key('ArrowDown', 40);
        assert.match(await focusedItem() || '', /^Show in Agents/, 'ArrowDown wraps to the first item');
        await key('End', 35);
        assert.match(await focusedItem() || '', /^Dismiss/, 'End moves to the last item');
        await key('Home', 36);
        assert.match(await focusedItem() || '', /^Show in Agents/, 'Home moves to the first item');
        await key('Escape', 27);
        await until(isClosed, 'Escape closes the keyboard menu');
        assert.ok(await triggerFocused());

        await press('Space');
        await until(isOpen, 'Space opens the menu');
        await key('Escape', 27);
        await until(isClosed, 'Escape closes the menu again');
        await key('ArrowUp', 38);
        await until(isOpen, 'ArrowUp on the more button opens the menu');
        assert.match(await focusedItem() || '', /^Dismiss/, 'ArrowUp opens on the last item');
        await key('Tab', 9);
        await until(isClosed, 'Tab closes the menu');
        assert.ok(!(await dom((sel) => q(sel).contains(document.activeElement), `${card} .attention-pop`)), 'Tab leaves the menu');

        await click(trigger, isOpen, 'the menu opens for an outside click');
        await click('#attentionTitle', isClosed, 'a click outside closes the menu');
        // Side by side, the other card's button stays clear of the open menu.
        if (viewport === sizes[0]) {
          await click(trigger, isOpen, 'the menu opens for another card');
          const other = '#attentionTickets .attention-card[data-attention-id="fixture-other"] .attention-more';
          await click(other, async () => await isClosed() && (await attr(other, 'aria-expanded')) === 'true',
            'opening a second menu closes the first');
          await key('Escape', 27);
          await until(async () => (await attr(other, 'aria-expanded')) === 'false', 'the second menu closes');
        }
      }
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
      assert.equal(await requestCount(), '1');
      const dismiss = '#attentionTickets [data-dismiss-attention="fixture-dismiss"]';
      await click('#attentionTickets .attention-more', () => visible(dismiss), 'attention menu exposes Dismiss');
      assert.equal(await dom(() => {
        const control = q('.attention-more');
        const menu = q('.attention-pop');
        const item = document.activeElement;
        const previous = q('.attention-card time').textContent;
        S.skew += 600_000;
        try { drawNow(); }
        finally { S.skew -= 600_000; }
        return !menu.hidden && menu.isConnected && control.getAttribute('aria-expanded') === 'true' &&
          menu.contains(item) && document.activeElement === item && q('.attention-card time').textContent !== previous;
      }), true, 'Updating the ticket time preserves its open menu and focus');
      await click(dismiss, async () => !(await visible(ticket)) && await requestCount() === '0',
        'the dismissed request and summary count update');
      await load('demo');
      assert.ok(!(await visible(ticket)), 'A fresh document keeps the same request dismissed');
      assert.equal(await requestCount(), '0');
      showRequest({ ...waiting, waiting_kind: 'input', since: waiting.since + 60_000 });
      await load('demo');
      await waitVisible(ticket);
      assert.equal(await requestCount(), '1', 'The changed request needs attention again');
      showRequest(waiting);
      await load('demo');
      await waitVisible(ticket);
    } finally {
      fixture = undefined;
    }
  });

  await check('Needs-you cards name each kind and keep Open in T3 visible with its reason', async () => {
    await size(...sizes[0]);
    await load('demo');
    if (await visible('#attentionMore')) {
      await click('#attentionMore', async () => (await attr('#attentionMore', 'aria-expanded')) === 'true', 'every request shows');
    }
    const cards = await dom(() => all('#attentionTickets .attention-card').filter(visible).map((card) => {
      const open = card.querySelector('.attention-open');
      return {
        kind: card.dataset.kind, chip: card.querySelector('.attention-kind')?.textContent.trim(),
        icon: !!card.querySelector('.attention-kind svg'), open: open?.textContent.trim(), tag: open?.tagName,
        disabled: open?.getAttribute('aria-disabled'), shown: visible(open),
        reason: document.getElementById(open?.getAttribute('aria-describedby'))?.textContent.trim(),
      };
    }));
    assert.equal(String(cards.length + await count('#ruleAlerts > li')), await text('#topAttention b'), 'The header counts every card and alert row');
    assert.deepEqual([...new Set(cards.map((card) => card.kind))].sort(), ['approval', 'error', 'question']);
    const labels = { question: 'Question', approval: 'Approval', error: 'Error' };
    for (const card of cards) {
      assert.equal(card.chip, labels[card.kind]);
      assert.ok(card.icon, `${card.kind} has an icon`);
      assert.deepEqual([card.open, card.tag, card.disabled, card.shown], ['Open in T3', 'BUTTON', 'true', true],
        'Demo keeps a visible, disabled Open in T3');
      assert.equal(card.reason, 'Demo data has no real T3 threads to open.');
    }
    const kinds = cards.map((card) => card.kind);
    assert.ok(kinds.lastIndexOf('question') < kinds.indexOf('error') && kinds.indexOf('approval') < kinds.indexOf('error'),
      'Requests come before errors');
    const disabled = '#attentionTickets .attention-card[data-kind="error"] .attention-open';
    const tipShown = () => dom((sel) => getComputedStyle(q(sel).nextElementSibling).visibility === 'visible', disabled);
    assert.ok(!(await tipShown()), 'The reason starts hidden');
    const before = await evaluate('location.hash');
    await click(disabled, async () => (await tipShown()) && (await evaluate('location.hash')) === before,
      'hovering and clicking the disabled button shows its reason and goes nowhere');
    await key('Escape', 27);
    assert.ok(!(await tipShown()), 'Escape hides the reason');

    const environment = 'check-control-room-environment';
    const waiting = demo.attention.find((node) => node.status === 'waiting' && node.thread);
    const failed = demo.attention.find((node) => node.status === 'failed' && node.thread);
    const helper = demo.attention.find((node) => node.status === 'failed' && !node.thread);
    snapshotFixture = {
      state: encode({ ...state, live: { ...state.live, health: { ...state.live.health, t3_environment: environment } } }),
      lineage: encode({ ...demo, attention: [waiting, failed, helper] }),
    };
    try {
      await load('real');
      const link = (id) => `#attentionTickets .attention-card[data-attention-id="${id}"] a.attention-open`;
      const href = (thread) => `t3code://threads/${environment}/${encodeURIComponent(thread)}`;
      await waitVisible(link(waiting.id));
      assert.equal(await attr(link(waiting.id), 'href'), href(waiting.thread));
      assert.equal(await attr(link(waiting.id), 'title'), 'Open this thread in T3 to answer');
      assert.equal(await attr(link(failed.id), 'href'), href(failed.thread));
      assert.equal(await attr(link(failed.id), 'title'), 'Open this thread in T3 to retry');
      const parent = await dom((id) => ROOM.summary.attention.find((node) => node.id === id).path.at(-1), helper.id);
      assert.equal(await attr(link(helper.id), 'href'), href(parent.thread || parent.id), 'A helper without a thread opens its parent');
      assert.equal(await attr(link(helper.id), 'title'), `Open the parent thread, ${parent.title}, in T3 to retry`);
      await dom(() => document.addEventListener('click', (event) => {
        const anchor = event.target.closest('a[href^="t3code://"]');
        if (!anchor) return;
        event.preventDefault();
        document.body.dataset.checkedTicketHref = anchor.getAttribute('href');
      }, true));
      await click(link(failed.id), async () => (await attr('body', 'data-checked-ticket-href')) === href(failed.thread),
        'Open in T3 on an error targets its thread');
    } finally {
      snapshotFixture = undefined;
    }
  });

  await check('Recent names open the agent in Agents', async () => {
    await size(...sizes[0]);
    await load('demo');
    assert.equal(await attr('#feed', 'tabindex'), '-1', 'The Recent list itself is not a tab stop');
    const link = '#feed a.feed-agent';
    await until(() => count(link), 'Recent agent links');
    const target = await dom((sel) => ({ name: q(sel).title, href: q(sel).getAttribute('href') }), link);
    const query = new URLSearchParams(target.href.split('?')[1]);
    assert.ok(target.href.startsWith('#/agents?') && query.get('family') && query.get('agent'));
    await click(link, async () => (await text('#agentSelectedTitle')) === target.name, 'a Recent name selects that agent');
    await routeIs('agents');
    await backTo('');
    assert.ok(await dom(() => document.activeElement?.matches('#feed a.feed-agent')), 'Back returns focus to the Recent name');
  });

  await check('Phone Now scrolls once and keeps an icon Notify button', async () => {
    for (const width of [390, 420]) {
      await size(width, 844);
      await load('demo');
      if (await visible('#attentionMore')) {
        await click('#attentionMore', async () => (await attr('#attentionMore', 'aria-expanded')) === 'true', 'every request shows');
      }
      const nested = await dom(() => all('#nowPage *').filter(visible).filter((el) =>
        /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1).map((el) => el.id || el.className));
      assert.deepEqual(nested, [], `Nothing inside Now scrolls on its own at ${width}px`);
      assert.ok(await dom(() => q('#nowPage').scrollHeight > q('#nowPage').clientHeight), 'The page itself scrolls');
      const rows = () => count('#feed > li');
      assert.equal(await rows(), 12, 'Recent shows twelve rows on a phone');
      await click('#feedMore', async () => (await rows()) > 12 && (await attr('#feedMore', 'aria-expanded')) === 'true',
        'Show more reveals the rest of Recent');
      await click('#feedMore', async () => (await rows()) === 12, 'Show fewer returns to twelve rows');
      const notify = await dom(() => {
        const button = q('#notifyBtn');
        const box = button.getBoundingClientRect();
        return { shown: visible(button), name: button.textContent.trim(), labelWidth: button.querySelector('.notify-label').getBoundingClientRect().width,
          width: box.width, height: box.height, inside: box.right <= innerWidth };
      });
      assert.deepEqual([notify.shown, notify.name, notify.inside], [true, 'Notify me', true]);
      assert.ok(notify.labelWidth <= 1 && notify.width >= 30 && notify.height >= 30, 'Notify is an icon with a hidden name');
      await send('Browser.setPermission', { permission: { name: 'notifications' }, setting: 'denied', origin });
      try {
        await click('#notifyBtn', () => visible('#notifyNote'), 'a refused permission shows a message');
        assert.match(await text('#notifyNote'), /^Notifications are blocked/);
        assert.equal(await attr('#notifyBtn', 'aria-pressed'), 'false');
        assert.ok(await dom(() => {
          const box = q('#notifyNote').getBoundingClientRect();
          return box.left >= 0 && box.right <= innerWidth;
        }), 'The message fits the phone width');
        await click('#notifyNoteClose', async () => !(await visible('#notifyNote')), 'the message closes');
      } finally {
        await send('Browser.setPermission', { permission: { name: 'notifications' }, setting: 'granted', origin });
      }
      await click('#notifyBtn', async () => (await attr('#notifyBtn', 'aria-pressed')) === 'true', 'phone notifications enabled');
      assert.equal(await text('#notifyBtn'), 'Notifying');
      await click('#notifyBtn', async () => (await attr('#notifyBtn', 'aria-pressed')) === 'false', 'phone notifications disabled');
    }
  });

  await check('Now paints placeholders until the first data arrives', async () => {
    await size(...sizes[0]);
    holdData = true;
    try {
      await send('Page.navigate', { url: 'about:blank' });
      await send('Page.navigate', { url: `${origin}/?demo` });
      await until(async () => {
        try { return await evaluate('document.readyState === "complete"'); }
        catch { return false; }
      }, 'the document with its data held');
      assert.equal(await attr('#roomTop', 'data-loading'), '', 'The header totals start as placeholders');
      assert.equal(await count('#attentionTickets .attention-skel'), 2);
      assert.equal(await count('#runningProjects .work-skel'), 3);
      assert.ok(await count('#feed .feed-skel') > 0);
      assert.equal(await text('#attentionEmpty'), 'Checking for requests');
      assert.ok(await dom(() => q('#attentionEmpty').getBoundingClientRect().width <= 1), 'The loading words are for screen readers');
    } finally {
      holdData = false;
      for (const requestId of heldRequests.splice(0)) await send('Fetch.continueRequest', { requestId }).catch(() => {});
    }
    await until(async () => (await text('#topTokens b')) !== '-', 'the held data');
    await until(async () => (await text('#attentionEmpty')) !== 'Checking for requests', 'Now data');
    assert.equal(await attr('#roomTop', 'data-loading'), null);
    assert.equal(await count('#nowPage .skel, #roomTop .skel'), 0, 'Every placeholder is replaced');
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
    await click(`${fourth} .attention-more`, () => visible(`${fourth} [data-dismiss-attention]`), 'open the last visible ticket menu');
    assert.equal(await dom((selector) => {
      const button = q(`${selector} [data-dismiss-attention]`);
      const menu = button.closest('.attention-pop');
      const original = ROOM.summary.attention;
      const waiting = original.find((item) => item.status === 'waiting');
      button.focus();
      try {
        ROOM.summary.attention = [{ ...waiting, id: 'earlier-wait', since: 1 }, ...original];
        drawShell();
        return !menu.hidden && menu.isConnected && document.activeElement === button && ROOM.queueOpen;
      } finally {
        ROOM.summary.attention = original;
        ROOM.queueOpen = false;
        closeAttentionMenu(false);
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

  await check('Dashboard brand shows the name and returns to Now', async () => {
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
    assert.match(await text('#nowTitle'), /^Now: ./, 'The heading names the project');
    await click('#clearProject', async () => !(await visible('#clearProject')), 'returns to all projects');
    await click('.current-work', () => visible('#agentSelectedTitle'), 'running thread opens agent details');
    await click('.room-brand', () => visible('#nowPage'), 'WAMT mark opens Now');
    await size(...sizes[2]);
    await click('#nowProject', async () => (await value('#nowProject')) !== '' &&
      /^#\/now\?project=/.test(await evaluate('location.hash')), 'phone project filter selects a named project', {
        afterInput: async () => { await key('Escape', 27); await key('End', 35); },
      });
  });

  await check('Choosing a project filters Needs you and Recent too, and says what it hides', async () => {
    const seen = () => dom(() => {
      const shown = (selector) => all(selector).filter((el) => el.getClientRects().length);
      const more = (selector) => Number(shown(selector + ' a')[0]?.textContent.match(/^(\d+) more in other projects$/)?.[1] || 0);
      return { title: q('#nowTitle').textContent, head: q('#topAttention b').textContent, picked: q('#nowProject').value,
        cards: all('#attentionTickets .attention-card').map((card) => card.dataset.attentionId), rules: all('#ruleAlerts > li').map((row) => row.dataset.ruleAlert),
        events: all('#feed > li').map((row) => row.dataset.key).filter((id) => id !== 'none'), hiddenNeeds: more('#attentionElsewhere'), hiddenEvents: more('#feedElsewhere'),
        empty: shown('#attentionEmpty')[0]?.textContent || '', wide: q('#nowPage').scrollWidth - q('#nowPage').clientWidth };
    });
    const expected = (project) => evaluate(`({ cards: visibleAttention(ROOM.summary).filter((node) => node.project === ${JSON.stringify(project)}).map((node) => node.id).sort(),
      events: [...S.feed.values()].filter((item) => KEY_KINDS.has(item.k) && item.project === ${JSON.stringify(project)}).map((item) => item.id).sort() })`);
    for (const viewport of [sizes[0], sizes[1], sizes[2]]) {
      await size(...viewport);
      await load('demo');
      await click('#attentionMore', async () => (await count('#attentionTickets .attention-card')) === 5, 'every card shows');
      const before = await seen();
      assert.equal(before.title, 'Now');
      assert.equal(before.cards.length + before.rules.length, Number(before.head));
      assert.equal(before.hiddenNeeds + before.hiddenEvents, 0, 'Nothing is hidden without a project');
      await evaluate(`location.hash = '#/now?project=acme-web'`);
      await until(async () => (await text('#nowTitle')) === 'Now: acme-web', 'the heading names the project');
      const web = await seen(), want = await expected('acme-web');
      assert.equal(want.cards.length, 2);
      assert.ok(want.events.length > 3);
      assert.deepEqual([[...web.cards].sort(), [...web.events].sort()], [want.cards, want.events], 'Only its own cards and events stay');
      assert.deepEqual(web.rules, [], 'Alerts about other projects are left out');
      assert.equal(web.hiddenNeeds, Number(before.head) - web.cards.length, 'The hidden requests and alerts are counted');
      assert.equal(web.hiddenEvents, before.events.length - web.events.length, 'The hidden events are counted');
      assert.equal(web.head, before.head, 'The header still counts every project');
      assert.ok(web.wide <= 0, `Now is ${web.wide} px too wide`);
      // The address keeps the choice.
      await load('demo', 'now?project=acme-web');
      await until(async () => (await text('#nowTitle')) === 'Now: acme-web' && (await count('#feed > li')) === web.events.length, 'the address alone brings the project back');
      assert.deepEqual((await seen()).cards, web.cards);
      assert.equal((await seen()).picked, 'acme-web');
      // One press shows all, and its focus has somewhere to go.
      await click('#attentionElsewhere a', async () => (await text('#nowTitle')) === 'Now', 'one press shows every project');
      assert.equal(await evaluate('document.activeElement?.id'), 'nowTitle');
      const after = await seen();
      assert.deepEqual([after.events, after.rules, after.hiddenNeeds, after.hiddenEvents], [before.events, before.rules, 0, 0], 'All projects brings back the rest');
      // Back undoes a choice, whichever way it went.
      await evaluate('history.back()');
      await until(async () => (await text('#nowTitle')) === 'Now: acme-web', 'Back returns to the project');
      await evaluate(`location.hash = '#/now'`);
      await until(async () => (await text('#nowTitle')) === 'Now', 'every project');
      await evaluate(`location.hash = '#/now?project=acme-api'`);
      await until(async () => (await text('#nowTitle')) === 'Now: acme-api', 'a project chosen from every project');
      await evaluate('history.back()');
      await until(async () => (await text('#nowTitle')) === 'Now', 'Back undoes the choice');
      // An alert goes with its project; the 5-hour plate belongs to all of them.
      await evaluate(`location.hash = '#/now?project=acme-api'`);
      await until(async () => (await text('#nowTitle')) === 'Now: acme-api', 'another project');
      const api = await seen();
      assert.deepEqual(api.rules, before.rules, 'Its context and budget alerts show');
      assert.equal(api.hiddenNeeds, Number(before.head) - api.cards.length - api.rules.length);
      await evaluate(`location.hash = '#/now?project=data-pipeline'`);
      await until(async () => (await text('#nowTitle')) === 'Now: data-pipeline', 'a quiet project');
      const quiet = await seen();
      assert.equal(quiet.empty, 'Nothing in data-pipeline needs you');
      assert.equal(quiet.hiddenNeeds, Number(before.head), 'A quiet project still says others need you');
      const plate = await evaluate(`(() => {
        const matches = RULES.matches;
        RULES.matches = [...matches, { rule: 'plate', key: 'plate:check', value: .9, end: now() + 3600000 }];
        try { drawNow(); return [...document.querySelectorAll('#ruleAlerts > li')].map((row) => row.dataset.ruleAlert); }
        finally { RULES.matches = matches; drawNow(); }
      })()`);
      assert.deepEqual(plate, ['plate'], 'The 5-hour plate shows with any project');
    }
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
        return captured.includes('An agent is waiting for you');
      } finally {
        A.on = false;
        delete document.hidden;
        window.Notification = NotificationBefore;
      }
    }), true);
  });

  await check('Alert rules show in Needs you, change in the page and notify once per event', async () => {
    const live = state.live;
    const rows = () => dom(() => all('#ruleAlerts > li').filter(visible).map((row) => row.dataset.ruleAlert));
    const panelOpen = async () => (await attr('#rulesBtn', 'aria-expanded')) === 'true' && visible('#rulesPanel');
    const openPanel = () => click('#rulesBtn', panelOpen, 'the alert rules open');
    const type = async (selector, digits) => {
      await click(selector, () => dom((sel) => document.activeElement === q(sel), selector), 'the number takes focus');
      await dom((sel) => q(sel).select(), selector);
      await send('Input.insertText', { text: digits });
      await press('Enter');
    };
    const reset = () => evaluate("localStorage.removeItem('wamt.demoRules'); localStorage.removeItem('wamt.dismissedRules')");
    await size(...sizes[0]);
    await load('demo');
    await reset();
    await load('demo');
    try {
      // The demo's own story: a full context, a project over budget, a losing streak.
      assert.deepEqual(await rows(), ['budget', 'context']);
      const spent = live.projects_today.find((project) => project.name === 'acme-api');
      assert.ok(spent.tokens > 150e6);
      assert.match(await text('[data-rule-alert="budget"]'), /^acme-api is over its daily budget\s*186M tokens today, budget 150M/);
      const failing = live.failing[0];
      assert.equal(await text(`.attention-card[data-attention-id="${failing.thread}"] .attention-rule`), `Failed ${failing.n} times in a row`);
      const headerCount = async () => Number(await text('#topAttention b'));
      const before = await headerCount();

      // Edit with the keyboard and the mouse; the page follows at once.
      await openPanel();
      assert.deepEqual(await dom(() => all('#rulesPanel [data-rule-n]').map((input) => input.value)), ['0', '2', '85', '80']);
      assert.equal(await count('#rulesPanel [data-rule]:checked'), 4);
      const waits = live.threads.filter((thread) => thread.waiting);
      const long = waits.filter((thread) => live.now - thread.waiting.since >= 60 * 60_000);
      assert.ok(long.length > 0 && long.length < waits.length, 'The demo has short and long waits');
      await type('[data-rule-n="wait"]', '60');
      await until(async () => (await dom(() => all('.attention-rule').filter((line) => line.textContent.includes('Waiting over 60 min')).length)) === long.length,
        'only the long waits are marked');
      assert.equal(await headerCount(), before, 'A line on a card is not counted twice');
      await type('[data-rule-n="plate"]', '60');
      await until(async () => String(await rows()) === 'plate,budget,context', 'the plate row comes first');
      assert.equal(await headerCount(), before + 1);
      await type('[data-rule-n="context"]', '500');
      await until(async () => (await value('[data-rule-n="context"]')) === '99', 'a number out of range is pulled in');
      assert.deepEqual(await rows(), ['plate', 'budget']);
      await click('[data-rule="plate"]', async () => String(await rows()) === 'budget', 'switching a rule off removes its row');
      await click('[data-remove-budget="acme-api"]', async () => (await rows()).length === 0, 'removing a budget removes its row');
      assert.equal(await dom(() => document.activeElement?.id), 'budgetProject', 'Focus moves on from the removed budget');
      await dom(() => { q('#budgetProject').value = 'infra'; });
      await type('#budgetTokens', '200');
      await until(() => visible('[data-budget="infra"]'), 'Enter adds the budget');
      assert.match(await text('[data-budget-today="infra"]'), /^119M so far today$/);
      assert.deepEqual(await rows(), [], 'infra is under its budget');
      await load('demo');
      await openPanel();
      assert.deepEqual(await dom(() => [q('[data-rule-n="wait"]').value, q('[data-rule="plate"]').checked, q('[data-budget]').dataset.budget, q('[data-budget]').value]),
        ['60', false, 'infra', '200'], 'The rules survive a reload');

      // Every rule at once, on a hidden page: one notification per event.
      const sent = await dom(() => {
        const before = window.Notification;
        const base = S.live;
        const captured = [];
        window.Notification = function (title, { tag }) { captured.push(tag.split(':')[0] + '|' + title); };
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        A.on = true;
        A.primed = false;
        changeRules({ budgets: [{ project: 'infra', tokens: 2e8 }] });
        const step = (minutes, extra) => {
          const at = base.now + minutes * 60_000;
          S.skew = at - Date.now();
          onLive({ ...base, ...extra, now: at });
          return captured.splice(0).filter((entry) => /^(wait|fails|ctx|plate|budget)/.test(entry));
        };
        const thread = { ...base.threads[0], id: 'rule-check', title: 'Rule check', waiting: null, run: null, updated: base.now };
        const changed = {
          threads: [...base.threads, { ...thread, waiting: { since: base.now + 60_000 }, ctx: { used: 90, max: 100 } }],
          failing: [...base.failing, { thread: 'rule-check-2', title: 'Second check', project: 'infra', n: 2, first: 1, last: 2 }],
          projects_today: [{ name: 'infra', tokens: 3e8 }],
          window: { ...base.window, pct: 0.9 },
        };
        try {
          const quiet = step(0, {});
          const first = step(1, changed);
          const again = [...step(2, changed), ...step(3, changed)];
          return { quiet, first, again };
        } finally {
          A.on = false;
          delete document.hidden;
          window.Notification = before;
        }
      });
      assert.deepEqual(sent.quiet, [], 'What already holds is not news');
      assert.deepEqual(sent.first, ['wait|An agent is waiting for you', 'fails|Second check failed 2 times in a row', 'ctx|Context 90% full',
        'plate|The plate is 90% eaten', 'budget|infra is over its daily budget']);
      assert.deepEqual(sent.again, [], 'Each event notifies once');

      // Dismiss a row: it stays away, and a new limit brings it back.
      await reset();
      await load('demo');
      const dismiss = '[data-rule-alert="budget"] [data-dismiss-rule]';
      await click(dismiss, async () => String(await rows()) === 'context', 'the row is dismissed');
      assert.ok(await dom(() => document.activeElement?.matches('#ruleAlerts button')), 'Focus moves to the next row');
      assert.equal(await headerCount(), before - 1);
      await load('demo');
      assert.deepEqual(await rows(), ['context'], 'A dismissed alert stays away after a reload');
      await openPanel();
      await type('[data-budget="acme-api"]', '160');
      await until(async () => String(await rows()) === 'budget,context', 'a new limit is a new question');
      await key('Escape', 27);
      await until(async () => !(await visible('#rulesPanel')), 'Escape closes the rules');
      assert.equal(await dom(() => document.activeElement?.id), 'rulesBtn');
      await click('[data-rule-alert="budget"] .rule-row', () => visible('#spendProjects'), 'a budget row opens Projects');
      await routeIs('spend');

      // On a phone the rules fit the page and nothing sticks out.
      await size(390, 844);
      await load('demo');
      await openPanel();
      assert.deepEqual(await dom(() => all('#attentionBar *').filter(visible).filter((el) => {
        const box = el.getBoundingClientRect();
        return box.left < 0 || box.right > innerWidth + 0.5;
      }).map((el) => el.id || el.className || el.tagName)), [], 'Needs you fits 390px with the rules open');
    } finally {
      await reset();
    }
  });

  await check('Open in T3 links target the installed thread route', async () => {
    // The demo state has no T3 environment, so a demo run supplies one.
    if (demoRun) snapshotFixture = { lineage: encode(demo), state: encode({ ...state, live: { ...state.live,
      health: { ...state.live.health, t3_environment: 'check-control-room-environment' } } }) };
    try {
      await size(...sizes[0]);
      await load('real');
      const pending = '#attentionTickets a.attention-open[href^="t3code://"]';
      await evaluate(`document.addEventListener('click', (event) => {
        const link = event.target.closest('a[href^="t3code://"]');
        if (!link) return;
        event.preventDefault();
        document.body.dataset.checkedProtocol = link.href;
      }, true)`);
      const validate = async () => /^t3code:\/\/threads\/[^/]+\/[^/?#]+$/.test(
        await attr('body', 'data-checked-protocol'));
      if (await visible(pending)) await click(pending, validate, 'ticket targets the installed thread route');
      await openRoute('agents', () => agentsReady('real'));
      await openAgent();
      const link = '#agentDetail a[href^="t3code://"]';
      if (!(await visible(link))) await click('#agentDetail [data-agent-sibling]', () => visible(link), 'helper with a T3 thread');
      await click(link, validate, 'agent targets the installed thread route');
    } finally {
      snapshotFixture = undefined;
    }
  });

  for (const mode of ['real', 'demo']) {
    const runner = mode === 'real' ? realOnly : check;
    await runner(`${mode} Recent defaults to Milestones and remembers All`, async () => {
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

  await check('Agents landing shows who needs you without moving the page', async () => {
    const order = (node) => [node, ...(node.kids || []).flatMap(order)];
    const nodes = order(demo.tree);
    const expected = nodes.find((node) => node.status === 'waiting') || nodes.find((node) => node.status === 'live');
    await size(...sizes[0]);
    await load('demo');
    await openRoute('agents', () => agentsReady('demo'));
    await until(async () => (await text('#agentSelectedTitle')) === expected.title, 'the landing shows the agent that needs you');
    assert.equal(await evaluate('location.hash'), '#/agents', 'The landing keeps its URL');
    assert.equal(await evaluate('scrollY'), 0, 'The page does not scroll');
    assert.equal(await dom(() => q('#agentList').scrollTop), 0, 'The list does not scroll');
    assert.notEqual(await evaluate('document.activeElement.id'), 'agentSelectedTitle', 'Focus stays put');
    assert.equal(await attr(`${agentRows}[aria-selected="true"]`, 'data-agent-row'), expected.id);
    assert.ok(await visible('.agent-legend'), 'The cookie legend and keyboard hint are shown');
    assert.match(await text('#agentFamilyHelp'), /launched/);
    await size(...sizes[2]);
    await load('demo', 'agents');
    await agentsReady('demo');
    assert.ok(!(await visible('#closeAgent')), 'Phones keep the list as the landing');
    assert.equal(await count(`${agentRows}[aria-selected="true"]`), 0);
  });

  await check('The agent shown on landing gains its T3 link when the environment arrives', async () => {
    const live = { ...state.live, health: { ...state.live.health, t3_environment: null } };
    snapshotFixture = { lineage: encode(demo), state: encode({ ...state, live }) };
    try {
      await size(...sizes[0]);
      await load('real', 'agents');
      await agentsReady('real');
      const link = '#agentDetail a[href^="t3code://"]';
      await waitVisible('#agentSelectedTitle');
      assert.ok(!(await visible(link)), 'No link without an environment');
      await evaluate(`onLive({ ...S.live, health: { ...S.live.health, t3_environment: 'check-control-room-environment' } })`);
      await waitVisible(link);
    } finally {
      snapshotFixture = undefined;
    }
  });

  await check('Opening an agent keeps the chosen tab and offers the other one', async () => {
    const failed = demo.tree.kids.find((node) => node.status === 'failed');
    const helperHref = '#/agents?' + new URLSearchParams({ family: demo.root_id, agent: failed.id });
    await size(...sizes[0]);
    await load('demo', 'agents');
    await agentsReady('demo');
    await switchView('history');
    await switchView('running');
    await click(`${agentRows}[data-agent-row="${demo.tree.id}"]`,
      async () => (await text('#agentSelectedTitle')) === demo.tree.title, 'main thread detail');
    await click(`#agentDetail ${hrefSelector(helperHref)}`,
      async () => (await text('#agentSelectedTitle')) === failed.title, 'errored helper detail');
    assert.equal(await attr(viewButton('running'), 'aria-selected'), 'true', 'Running stays selected');
    assert.match(await text('#agentTabNote'), /in History, not Running/);
    await click('#agentTabNote button', async () => (await attr(viewButton('history'), 'aria-selected')) === 'true' &&
      (await attr(`${agentRows}[aria-selected="true"]`, 'data-agent-row')) === failed.id, 'History shows the errored agent on request');
    assert.ok(!(await visible('#agentTabNote')), 'The note goes once the agent is listed');
    // Without a chosen tab, a live update must not flip it under an opened agent.
    await load('demo', `agents?${new URLSearchParams({ family: demo.root_id, agent: demo.tree.id })}`);
    await agentsReady('demo');
    assert.equal(await attr(viewButton('running'), 'aria-selected'), 'true');
    await evaluate('Object.assign(ROOM.family.totals, { live: 0, waiting: 0 }); syncAgents()');
    assert.equal(await attr(viewButton('running'), 'aria-selected'), 'true', 'A live update keeps the tab');
  });

  await check('Board filter takes / and matches title, project and lead', async () => {
    await size(...sizes[0]);
    await load('demo', 'board');
    await routeReady('board');
    const titles = () => dom((selector) => all(selector).filter(visible).map((card) => card.title), boardCards);
    const lanes = () => dom(() => all('#boardLanes [data-board-lane]').filter(visible).map((lane) => lane.dataset.project));
    const before = (await titles()).length;
    const type = async (query) => {
      await key('a', 65, 2);
      await send('Input.insertText', { text: query });
    };
    await key('/', 191);
    await until(() => evaluate('document.activeElement.id === "boardSearch"'), '"/" focuses the Board filter');
    assert.equal(await value('#boardSearch'), '', '"/" is not typed into the filter');
    await type('check');
    await until(async () => {
      const shown = await titles();
      return shown.length && shown.length < before && shown.every((title) => /check/i.test(title));
    }, 'cards filtered by title');
    const project = demo.cards.find((card) => card.status === 'done' && card.activity >= demo.day_start).project;
    await type(project);
    await until(async () => JSON.stringify(await lanes()) === JSON.stringify([project]), 'lanes filtered by project');
    const led = demo.cards.find((card) => card.lead && card.status === 'working' &&
      !card.title.toLowerCase().includes(card.lead.toLowerCase()) && !card.project.includes(card.lead));
    await type(led.lead);
    await until(async () => (await titles()).includes(led.title), 'cards filtered by lead');
    await key('Escape', 27);
    await until(async () => (await value('#boardSearch')) === '' && (await titles()).length === before, 'Escape clears the filter');
    assert.ok(await dom(() => {
      const leads = all('#boardLanes .board-lane').map((lane) => [lane, lane.querySelector('.board-lane-lead').textContent.replace(/^mostly under /, '')]);
      return leads.some(([, lead]) => lead) && leads.every(([lane, lead]) => !lead ||
        [...lane.querySelectorAll('.board-lead')].every((el) => el.textContent !== lead));
    }), 'A lane names its main lead once and its cards drop that line');
    const older = demo.cards.find((card) => card.status === 'done' && card.activity < demo.day_start);
    const week = '#boardPage [data-board-window="week"]';
    await click(week, async () => (await attr(week, 'aria-selected')) === 'true' &&
      (await dom(() => all('#boardLanes .board-week').filter(visible).map((el) => el.closest('[data-board-card]').title)))
        .includes(older.title), 'Seven days marks cards from before today');
    const beforeToday = (card) => (card.status === 'done' ? card.activity : card.status === 'error' ? card.error_at ?? card.activity : Infinity) < demo.day_start;
    const olderTitles = demo.cards.filter(beforeToday).map((card) => card.title);
    const marks = await dom(() => all('#boardLanes [data-board-card]').filter(visible).map((card) => [card.title, !!card.querySelector('.board-week')]));
    assert.ok(marks.every(([title, marked]) => marked === olderTitles.includes(title)), 'Only cards from before today carry the mark');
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
    for (const [tabs, panel] of [['ledgerTabs', 'ledger'], ['dietTabs', 'diet'], ['whenTabs', 'when']]) {
      const next = `#${tabs} button[aria-selected="false"]`;
      await findSpendControl(next, spend);
      const day = await attr(next, 'data-i');
      // Every demo day shares one timeline file, so When can end up with the same
      // markup. A mark on the old content shows that it was replaced.
      const shown = `#${panel} > :first-child`;
      const reading = async () => /^Reading that day/.test((await text(shown)) || '');
      await until(async () => (await count(shown)) && !(await reading()), `${panel} content before the click`);
      const before = await html(`#${panel}`);
      await dom((sel) => { q(sel).setAttribute('data-check-old', ''); }, shown);
      const target = `#${tabs} button[data-i="${day}"]`;
      await click(target, async () => (await attr(target, 'aria-selected')) === 'true' &&
        !(await count(`#${panel} [data-check-old]`)) && !(await reading()) &&
        (panel === 'when' && demoRun || (await html(`#${panel}`)) !== before), `${panel} day content changes`);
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

  await check("Today's timeline follows live updates and keeps your place", async () => {
    await size(...sizes[0]);
    await load('demo', 'spend/when');
    await spendReady();
    await waitVisible('#when .when-peak');
    const asked = () => evaluate(`performance.getEntriesByType('resource').filter((item) => item.name.endsWith('/timeline.json')).length`);
    const line = () => dom(() => parseFloat(q('#when .when-now').style.left));
    // Agents work on for a while: the clock and one thread move.
    const later = (ms) => evaluate(`onLive({ ...S.live, now: now() + ${ms},
      threads: S.live.threads.map((t, i) => (i ? t : { ...t, updated: t.updated + ${ms} })) })`);
    const lane = '#when .when-lane[data-thread]:nth-of-type(6)';
    await waitVisible(lane);
    await dom((selector) => { window.checkLane = q(selector); checkLane.focus(); }, lane);
    assert.equal(await asked(), 1);
    const start = await line();
    await later(5000);
    await frames();
    assert.equal(await asked(), 1, 'Not read again within a minute');
    await later(2 * 3600000);
    await until(async () => (await asked()) === 2, 'a new timeline request');
    assert.ok(Math.abs(await line() - start - 100 / 12) < 0.1, `Two hours move the line from ${start}% to ${await line()}%`);
    assert.ok(!/Reading that day/.test(await text('#when')), 'The drawing stays while the next one is read');
    await frames();
    assert.ok(await dom(() => document.activeElement === checkLane), 'The same lane keeps the focus');
    // The answer can differ. Only what differs is replaced, wherever the lane lands.
    const kept = await evaluate(`(() => {
      const lane = document.activeElement, scroller = document.querySelector('.when-scroll');
      const data = structuredClone(WHEN.data);
      data.lanes.reverse();
      data.lanes.unshift({ ...data.lanes[0], id: 'thread:check:new', title: 'A new lane' });
      const bar = lane.querySelector('.bar');
      showTip(bar, 300, 300);
      morphHtml(document.querySelector('#when'), whenHtml(data));
      return { first: document.querySelector('#when .when-lane .nm').textContent, focus: document.activeElement === lane && lane.isConnected,
        bar: bar.isConnected, tip: document.querySelector('#tip').classList.contains('show') };
    })()`);
    assert.deepEqual(kept, { first: 'A new lane', focus: true, bar: true, tip: true });
    // Coming back to the tab reads it again once what it holds is old.
    await openSpendTab('#/spend/live');
    await evaluate('S.skew += 90000');
    await openSpendTab('#/spend/when');
    await until(async () => (await asked()) === 3, 'a request on returning to the tab');
    // An earlier day does not change.
    await click('#whenTabs button[data-i="1"]', async () => (await asked()) === 4, 'yesterday is read');
    await later(3600000);
    await frames();
    assert.equal(await asked(), 4, 'Yesterday is not read again');
    await click('#whenTabs button[data-i="0"]', async () => (await asked()) === 5, 'today is read');
    const cost = await evaluate(`(() => {
      const started = performance.now();
      for (let i = 0; i < 200; i++) onLive({ ...S.live, now: S.live.now + 100 });
      return (performance.now() - started) / 200;
    })()`);
    console.log(`A live update with When open takes ${cost.toFixed(2)} ms`);
    assert.ok(cost < 10, `A live update with When open takes ${cost.toFixed(2)} ms`);
  });

  await check('Ledger, Days and Projects keep your place through live updates', async () => {
    await size(...sizes[0]);
    // One source eats a lot more today, which also moves its row up.
    const eatMore = (thread) => evaluate(`(() => {
      const days = structuredClone(S.days), day = days.days[0], id = ${JSON.stringify(thread)};
      const source = day.sources.find((s) => s.thread === id);
      day.total.w += source.total.w * 4; day.total.n += 7;
      source.total.w *= 5; source.total.n += 7;
      day.sources.sort((a, b) => b.total.w - a.total.w);
      onDays(JSON.stringify(days));
    })()`);
    for (const [tab, pick] of [['ledger', 'td'], ['days', 'em']]) {
      await load('demo', `spend/${tab}`);
      await spendReady();
      const rows = `#${tab} [data-thread]`;
      await waitVisible(rows);
      // The focus goes on the third row and the selection on the first.
      const start = await dom((selector, part) => {
        const row = all(selector)[2], words = all(selector)[0].querySelector(part).firstChild;
        row.scrollIntoView({ block: 'center', behavior: 'instant' });
        row.focus({ preventScroll: true });
        window.checkRow = row;
        getSelection().setBaseAndExtent(words, 0, words, 6);
        return { thread: row.dataset.thread, words: String(getSelection()), top: q('#spendBody').scrollTop, text: q('#spendBody').textContent };
      }, rows, pick);
      const place = () => dom(() => ({ thread: document.activeElement?.dataset?.thread, same: document.activeElement === checkRow,
        words: String(getSelection()), top: q('#spendBody').scrollTop }));
      const kept = { thread: start.thread, same: true, words: start.words, top: start.top };
      assert.equal(start.words.length, 6, 'Some text is selected');
      await evaluate(`(() => { window.checkChanges = 0;
        new MutationObserver((records) => { checkChanges += records.length; }).observe(document.querySelector('#${tab}'), { childList: true, characterData: true, subtree: true }); })()`);
      await evaluate('onLive({ ...S.live, now: S.live.now + 1000 })');
      await frames();
      assert.deepEqual(await place(), kept, `${tab}: an update that changes nothing shown`);
      assert.equal(await evaluate('checkChanges'), 0, `${tab} is not drawn again for nothing`);
      await eatMore(start.thread);
      await frames();
      assert.ok(await evaluate('checkChanges') > 0, `${tab} shows the new figures`);
      assert.deepEqual(await place(), kept, `${tab}: an update that changes the figures`);
      // Enter opens the row's day. Whatever happens to the row, Escape comes back to it.
      await evaluate('getSelection().removeAllRanges()');
      await key('Enter', 13);
      await until(() => visible('#drillTitle'), `${tab} row opens its drill-down`);
      await eatMore(start.thread);
      await dom((name, id) => {
        const box = q('#' + name);
        box.querySelector(`[data-thread=${JSON.stringify(id)}]`).remove();
        box._roomHtml = null;
        drawSpend(true);
      }, tab, start.thread);
      await key('Escape', 27);
      await until(async () => !(await visible('#drill')), 'the drill-down closes');
      assert.equal((await place()).thread, start.thread, `${tab}: Escape goes back to the row that was opened`);
    }
    await load('demo', 'spend/projects');
    await spendReady();
    await waitVisible('#projects tbody tr');
    assert.ok(await evaluate(`(() => {
      const cell = document.querySelector('#projects .projname').firstChild;
      getSelection().setBaseAndExtent(cell, 0, cell, 4);
      const words = String(getSelection());
      onLive({ ...S.live, now: S.live.now + 1000 });
      const days = structuredClone(S.days);
      days.projects.at(-1).n30 += 1;
      onDays(JSON.stringify(days));
      return words.length === 4 && cell.isConnected && String(getSelection()) === words;
    })()`), 'Projects keeps the selected text');
  });

  await check('Spend search, exports and calibration', async () => {
    await size(...sizes[0]);
    await load('demo', 'spend');
    await spendReady();
    const spend = await spendTabs();
    await evaluate(`Object.defineProperty(navigator, 'clipboard', {value: {
      writeText: async (text) => { document.body.dataset.testClipboard = text; }
    }})`);
    await findSpendControl('#liveFilter', spend);
    await click('#liveFilter', async () => (await value('#liveFilter')) === 'no-control-room-match' &&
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
    // The demo's own weekly reading leaves nothing to set by hand.
    await evaluate('onLive({ ...S.live, cc_limits: null })');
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

  await check('The weekly meter shows the reset, split and forecast behind the percent Claude Code reports', async () => {
    await size(...sizes[0]);
    await load('demo', 'spend/overview');
    await spendReady();
    const meter = () => dom(() => {
      const box = q('#weekFigures .wkmeter');
      return { text: box?.textContent.replace(/\s+/g, ' ') || '', forecast: box?.querySelector('.forecast')?.textContent || '',
        models: box ? [...box.querySelectorAll('.wbar i')].filter(visible).map((el) => el.dataset.tip) : [] };
    });
    const demoWeek = await meter();
    assert.match(demoWeek.text, /^55% ?of the weekly limit; resets Saturday 16:20 /, 'The demo shows its weekly reading');
    // A newer reading alone, with the same day figures, moves the meter.
    await evaluate(`onLive({ ...S.live, cc_limits: { at: now(), seven_day: { pct: 40, resets_ms: now() + (2 * 24 + 1) * 3600000 } } })`);
    const { text: said, forecast, models } = await meter();
    assert.match(said, /^40% ?of the weekly limit; resets Friday 17:20 /);
    assert.ok(!/No usage in this window/.test(said), said);
    assert.ok(models.length >= 2 && models.every((tip) => /% of the weekly cap$/.test(tip)), `The bar splits by model: ${models.join(', ')}`);
    assert.match(forecast, /^At this pace \(.+% of the week a day.+\), (out by|about)/);
    assert.equal(await evaluate('Math.round(weekState().pct * 100)'), 40, 'The 80% alert reads the same percent');
  });

  await check('An open weekly form keeps what is typed while the day figures change', async () => {
    await size(...sizes[0]);
    await load('demo', 'spend/overview');
    await spendReady();
    await evaluate('onLive({ ...S.live, cc_limits: null })');
    await click('#wkOpen', () => visible('#wkIn'), 'weekly calibration opens');
    await click('#wkIn', async () => (await value('#wkIn')) === '55', 'weekly calibration accepts percent', {
      afterInput: () => send('Input.insertText', { text: '55' }),
    });
    const total = '#weekFigures .weektot .big';
    const before = await text(total);
    await evaluate('onDays(JSON.stringify({ ...S.days, week_info: { ...S.days.week_info, total_w: S.days.week_info.total_w * 2 } }))');
    await until(async () => (await text(total)) !== before, 'the week figures follow the new data');
    assert.equal(await value('#wkIn'), '55', 'The typed percent stays');
    assert.equal(await evaluate('document.activeElement?.id'), 'wkIn', 'The field keeps the focus');
    await click('#wkCancel', () => visible('#wkOpen'), 'weekly calibration cancels');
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
        stripTip: document.querySelector('#info-today').dataset.tip };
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
      return { value: row.cells[1].firstChild.textContent, scope: q('#days .scope')?.textContent || '' };
    });
    assert.equal(daysCell.value, tx.compactDay, 'Days All tokens matches the readout');
    assert.match(daysCell.scope, /Token rows count Claude Code and Codex transcripts.* the same totals as Overview and the Ledger/);
    await openSpendTab('#/spend/ledger');
    const ledger = await dom(() => [...q('#ledger tfoot tr').cells].map((cell) => cell.textContent.trim()));
    assert.equal(ledger[1], tx.n.toLocaleString('en-US'), 'Ledger requests match');
    assert.equal(ledger[5], await evaluate(`compact(${tx.dayOut})`), 'Ledger output matches');
  });

  await check('Spend leads with dollars, says they are estimates, and its totals agree', async () => {
    await size(...sizes[0]);
    await load('demo', 'spend/overview');
    await spendReady();
    await waitVisible('#weekFigures .weektot .big');
    const sums = await evaluate(`(() => {
      const add = (rows, of) => rows.reduce((a, row) => a + of(row), 0), D = S.days;
      return { week: usd(add(D.week, (d) => d.total.w)), week7: usd(add(D.projects, (p) => p.w7)),
        month: usd(add(D.month, (d) => d.w)), month30: usd(add(D.projects, (p) => p.w30)), today: usd(D.days[0].total.w),
        forms: [0, 4.2e5, 99.994e6, 99.996e6, 2122.21e6, 1234567e6].map(usd) };
    })()`);
    assert.deepEqual(sums.forms, ['$0.00', '$0.42', '$99.99', '$100', '$2,122', '$1,234,567'], 'One way to write money');
    assert.equal(await text('#weekFigures .weektot .big'), sums.week, 'The week is the sum of its days');
    assert.equal(sums.week7, sums.week, 'Projects count the same seven days');
    assert.equal(sums.month30, sums.month, 'Projects count the same 30 days');
    assert.ok((await text('#readout')).includes(`${sums.today} at Claude API list prices`));
    for (const hash of await spendTabs()) {
      await openSpendTab(hash);
      // Without the words that only a screen reader gets, which repeat the tooltips.
      const says = (await dom(() => {
        const spoken = all('#spendBody .vh:not([hidden])');
        for (const el of spoken) el.hidden = true;
        try { return q('#spendBody').innerText; } finally { for (const el of spoken) el.hidden = false; }
      })).replace(/\s+/g, ' ');
      assert.ok(!/weighted/i.test(says), `${hash} explains weighted units in tooltips only`);
      assert.ok(!/\$\d{4}/.test(says), `${hash} separates thousands`);
      const first = says.search(/\$\d/);
      if (first < 0) continue;
      const near = says.slice(Math.max(0, first - 450), first + 120);
      assert.match(near, /estimate/i, `${hash} says its dollars are an estimate: ${near}`);
      assert.match(near, /not (a|money off a) bill/, `${hash} says its dollars are not a bill: ${near}`);
    }
    await openSpendTab('#/spend/days');
    assert.equal(await text('#monthBox .monthtot .big'), sums.month);
    await openSpendTab('#/spend/projects');
    assert.deepEqual(await dom(() => [1, 3].map((i) => q('#projects tfoot tr').cells[i].textContent)), [sums.month, sums.week]);
    await openSpendTab('#/spend/ledger');
    const bill = await dom(() => ({ head: [...q('#ledger thead tr').cells].slice(-2).map((cell) => cell.textContent), total: [...q('#ledger tfoot tr').cells].slice(-2).map((cell) => cell.textContent) }));
    assert.deepEqual(bill, { head: ['Est. cost', 'Share'], total: [sums.today, '100%'] }, 'The Ledger shows cost and share together');
  });

  await check('The header count explains itself, and Now, Spend and Board agree on who waits and works', async () => {
    const lead = demo.root_id;
    for (const viewport of [sizes[0], sizes[2]]) {
      await size(...viewport);
      await load('demo', 'spend/overview');
      await spendReady();
      const link = '#topAttention';
      await until(async () => (await attr(link, 'data-tip')) && /waiting/.test(await text('#topAttentionParts')), 'the parts of the count');
      const head = await dom(() => ({ total: Number(q('#topAttention b').textContent), said: q('#topAttention').textContent, tip: q('#topAttention').dataset.tip,
        working: Number(q('#topWorking b').textContent), readout: q('#readout').textContent }));
      const parts = Object.fromEntries([...head.said.matchAll(/(\d+) (waiting|error|alert)/g)].map(([, n, kind]) => [kind, Number(n)]));
      assert.equal(parts.waiting + parts.error + parts.alert, head.total, `${head.said} adds up`);
      assert.match(head.said, /^\d+ need you: 3 waiting, 2 errors, 2 alerts$/);
      assert.ok(head.tip.startsWith('<b>3 waiting, 2 errors, 2 alerts</b>'), head.tip);
      assert.match(head.readout, new RegExp(`Right now: ${head.working} agents working, 1 of them a subagent, and ${parts.waiting} agents waiting for you\\.$`));
      // A key opens the explanation, a press goes to what it counts.
      const shown = () => dom(() => q('#tip').classList.contains('show') && q('#tip').textContent);
      await key('Tab', 9);
      await dom((selector) => q(selector).focus(), link);
      await until(async () => /3 waiting, 2 errors/.test(await shown()), 'focus opens the explanation');
      await press('Enter');
      await until(async () => (await evaluate('location.hash')) === '#/now', 'the count leads to Now');
      await routeIs('now');
      assert.equal(await evaluate('document.activeElement?.id'), 'attentionTitle');
      assert.equal(await shown(), false, 'The explanation closes once the focus has moved on');
      const now = await dom(() => ({ alerts: all('#ruleAlerts > li').length, badges: Object.fromEntries(all('.work-lead .room-pr-badge')
        .map((el) => [el.closest('[data-work-lead]').dataset.workLead, el.textContent])) }));
      assert.equal(now.alerts, parts.alert);
      assert.equal(now.badges[lead], '2 PRs open by helpers');
      await openRoute('board', () => routeReady('board'));
      const board = await evaluate(`({ waiting: ROOM.board.cards.filter((card) => card.status === 'waiting').length, working: ROOM.board.cards.filter((card) => card.status === 'working').length })`);
      assert.deepEqual(board, { waiting: parts.waiting, working: head.working });
      // The two pull requests are listed with the helper that opened each one.
      await load('demo', `agents?${new URLSearchParams({ family: demo.root_id, agent: lead })}`);
      await waitVisible('[data-agent-pr-list]');
      const listed = await dom(() => ({ badge: q('[data-agent-pr-list] .room-pr-badge').textContent,
        rows: all('[data-agent-pr-list] li').map((row) => [row.querySelector('strong').textContent.split(' ')[0], row.querySelector('small').textContent, row.querySelector('.agent-pr-by')?.textContent || '']) }));
      assert.equal(listed.badge, now.badges[lead], 'Agent details says the same as Now');
      assert.deepEqual(listed.rows.filter(([, state]) => state === 'Open'), [['#57', 'Open', 'by helper Refactor auth middleware'], ['#60', 'Open', 'by helper Map the service boundaries']]);
      assert.deepEqual(listed.rows[0], ['#54', 'Merged', ''], 'Its own pull request comes first, unmarked');
    }
    // One of each, and nothing at all.
    const words = await evaluate(`(() => {
      const attention = ROOM.summary.attention, matches = RULES.matches;
      const say = (nodes, rules) => { ROOM.summary.attention = nodes; RULES.matches = rules; drawShell(); return document.querySelector('#topAttention').textContent; };
      try {
        return [say(attention.filter((node) => node.status === 'waiting').slice(0, 1), []), say([], []),
          say(attention.filter((node) => node.status === 'failed').slice(0, 1), matches.filter((match) => match.rule === 'budget'))];
      } finally { ROOM.summary.attention = attention; RULES.matches = matches; drawShell(); }
    })()`);
    assert.deepEqual(words, ['1 needs you: 1 waiting', '0 need you', '2 need you: 1 error, 1 alert']);
  });

  await check('Every explanation opens with a key and a tap, and every chart says its point in words', async () => {
    const found = [], listed = {};
    const routes = ['now', 'agents', 'prs', 'prs?state=unavailable', 'board', ...['overview', 'live', 'days', 'when', 'diet', 'projects', 'ledger'].map((tab) => `spend/${tab}`)];
    const shown = () => dom(() => q('#tip').classList.contains('show') ? q('#tip').textContent : '');
    for (const viewport of [sizes[0], sizes[2]]) {
      await size(...viewport);
      for (const route of routes) {
        const where = `${route} at ${viewport[0]}`;
        await load('demo', route);
        await routeReady(route.split(/[/?]/)[0]);
        if (route === 'spend/when') await waitVisible('#when .when-peak');
        await frames();
        const view = await dom(() => ({ words: all('[data-tip]').filter((el) => visible(el) && el.dataset.tip && !el.closest('[data-chart]')).length,
          charts: [...new Set(all('[data-tip]').filter(visible).map((el) => el.closest('[data-chart]')?.dataset.chart).filter(Boolean))], bad: unreachableTips(document),
          infos: all('.info').filter(visible).map((el) => el.id) }));
        listed[where] = `${view.words} explained words, ${view.infos.length} buttons, ${view.charts.length} charts`;
        found.push(...view.bad.map((text) => `${where}: ${text}`));
        // One button for each heading or table, not a stop for every figure.
        assert.ok(view.infos.length <= 3, `${where} has ${view.infos.length} buttons`);
        for (const id of view.infos) {
          // A key opens it, Escape puts it away, a tap opens it again.
          await dom(() => { document.activeElement?.blur(); });
          await key('Tab', 9);
          await dom((name) => q('#' + name).focus(), id);
          const said = await dom((name) => q('#' + document.getElementById(name).getAttribute('aria-describedby')).textContent, id);
          const same = (a, b) => a.replace(/\s/g, '') === b.replace(/\s/g, '');
          await until(async () => same(await shown(), said), `${where}: focus opens ${id}`);
          await key('Escape', 27);
          assert.equal(await shown(), '', `${where}: Escape closes ${id}`);
          await click('#' + id, async () => same(await shown(), said), `${where}: a press opens ${id}`);
          const box = await dom(() => { const { left, top, right, bottom } = q('#tip').getBoundingClientRect(); return { left, top, right, bottom, w: innerWidth, h: innerHeight }; });
          assert.ok(box.left >= 0 && box.right <= box.w && box.top >= 0 && box.bottom <= box.h, `${where}: ${id} opens inside the window ${JSON.stringify(box)}`);
          await key('Escape', 27);
        }
      }
      // The three that a phone could not open before.
      await load('demo', 'spend/overview');
      await spendReady();
      for (const [target, says] of [['#topTokens', /T3 tokens today/], ['#readout .pace', /median cost/]]) {
        await dom((selector) => q(selector).click(), target);
        assert.match(await shown(), says, `${target} answers a tap`);
        await key('Escape', 27);
      }
      await load('demo', 'spend/days');
      await spendReady();
      await waitVisible('#days .cmpt');
      const prs = await dom(() => ({ head: all('#days th').map((el) => el.textContent), note: q('#prCostNote').innerText, columns: all('#days td[data-column="Share of thread cost"]').length }));
      assert.ok(prs.head.includes('Share of thread cost') && prs.columns > 0, 'The cost column says that it is a share');
      assert.match(prs.note, /share of the cost of the threads that linked it/);
      // A row of the live table gathers its figures on focus.
      await load('demo', 'spend/live');
      await spendReady();
      await waitVisible('#board .row[data-thread]');
      await key('Tab', 9);
      await dom(() => all('#board .row[data-thread]').find((row) => row.querySelector('.ctx[data-tip]')).focus());
      await until(async () => /Context in use: [\d,]+ of [\d,]+ tokens/.test(await shown()), 'a focused row shows its exact figures');
      await key('Escape', 27);
    }
    report.explanations = listed;
    console.log(Object.entries(listed).map(([where, what]) => `Explanations, ${where}: ${what}`).join('\n'));
    assert.deepEqual(found, []);
    // The rule itself fires on a word that only a mouse can open, and on a chart without words.
    const planted = await dom(() => {
      const word = Object.assign(document.createElement('span'), { textContent: 'planted' }), bar = Object.assign(document.createElement('i'), { textContent: 'bar' });
      word.dataset.tip = 'Planted words'; bar.dataset.tip = 'Planted bar'; bar.dataset.chart = 'planted';
      q('.spend-panel:not([hidden])').append(word, bar);
      const caught = unreachableTips(document);
      word.remove(); bar.remove();
      return caught.length;
    });
    assert.equal(planted, 2, 'A planted word and a planted chart are both caught');
  });

  await check('The paper sky matches the strips, comes to rest and respects reduced motion', async () => {
    const motion = (value) => send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value }],
    });
    const paper = () => dom(() => visible(q('#sky canvas')) && !visible(q('#skyPicture svg'))
      && q('#skyPicture').dataset.paper === 'settled');
    try {
      await motion('no-preference');
      for (const viewport of [sizes[0], sizes[2]]) {
        await size(...viewport);
        for (const route of ['now', 'spend']) {
          const what = route + ' at ' + viewport.join('x');
          await load('demo', route, 'light', { snapshot: null });
          await pictureReady();
          await until(paper, 'settled canvas and hidden SVG on ' + what, 4000);
          assert.equal(await dom(() => all('#trySky button').length), 6);
          assert.equal(await visible('#trySky'), route === 'now');
          assert.equal(await dom(() => all('#skyLinks a').length === 8 && all('#skyLinks a').every(a =>
            a.tabIndex === -1 && a.getAttribute('aria-hidden') === 'true' && a.title && a.hash.startsWith('#/agents?')
            && a.offsetWidth >= 24 && a.offsetHeight >= 24)), true, what);
          assert.equal(await dom(() => all('#skyPicture [data-actor]').length), 8);
          // Count callbacks as they run. Scroll stops have their own frame when
          // a table changes. No polling or harness frames during this interval.
          const runs = await dom(async () => {
            const request = window.requestAnimationFrame;
            let count = 0;
            window.requestAnimationFrame = (callback) => {
              const id = request((time) => {
                if (id !== scrollStopsQueued) count++;
                callback(time);
              });
              return id;
            };
            try {
              await new Promise((resolve) => setTimeout(resolve, 500));
              return count;
            } finally {
              window.requestAnimationFrame = request;
            }
          });
          assert.equal(runs, 0, 'No frames at rest on ' + what);
          // The top two pixels are above both toolbars and all scenery.
          // Read the composited PNG, since WebGL can discard its drawing buffer.
          const { data } = await send('Page.captureScreenshot', {
            format: 'png', fromSurface: true, clip: { x: 0, y: 0, width: viewport[0], height: 2, scale: 1 },
          });
          const samples = await dom(async (png) => {
            const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
            const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
            const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
            ctx.drawImage(image, 0, 0);
            image.close();
            return all('#skyPicture [data-strip]').map((strip) => {
              const box = strip.getBoundingClientRect(), x = Math.floor(box.left + box.width / 2);
              const actual = [...ctx.getImageData(x, 1, 1, 1).data].slice(0, 3);
              const expected = strip.getAttribute('fill').slice(1).match(/../g).map((v) => parseInt(v, 16));
              return { x, actual, expected };
            });
          }, data);
          assert.equal(samples.length, 25, 'All strips on ' + what);
          for (const { x, actual, expected } of samples) {
            assert.ok(actual.every((v, i) => Math.abs(v - expected[i]) <= 2),
              `${what} at x=${x} has RGB ${actual}, expected ${expected} within 2`);
          }
          // The sun is whole: its rim shows on all four sides.
          const sun = await dom(() => {
            const rim = all('#skyPicture circle[fill="#fff6dd"]').at(-1).getBoundingClientRect();
            return { x: rim.left, y: rim.top, size: rim.width };
          });
          const left = Math.floor(sun.x), high = Math.floor(sun.y), side = Math.ceil(sun.size) + 1;
          const disc = await send('Page.captureScreenshot', {
            format: 'png', fromSurface: true, clip: { x: left, y: high, width: side, height: side, scale: 1 },
          });
          const rim = await dom(async (png, x, y, r) => {
            const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
            const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
            const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
            ctx.drawImage(image, 0, 0);
            return [[0, -1], [1, 0], [0, 1], [-1, 0]].map(([dx, dy]) =>
              [...ctx.getImageData(Math.floor(x + dx * r * 0.9), Math.floor(y + dy * r * 0.9), 1, 1).data].slice(0, 3));
          }, disc.data, sun.x - left + sun.size / 2, sun.y - high + sun.size / 2, sun.size / 2);
          // Hills may cover the lower side, and in the thin sky their shadow reaches the others.
          for (const i of route === 'now' ? [0, 1, 3] : [0]) {
            assert.ok(rim[i].every((v, k) => Math.abs(v - [255, 246, 221][k]) <= 12),
              `${what} has RGB ${rim[i]} on side ${i} of the sun, expected its rim`);
          }
          await motion('reduce');
          await until(() => dom(() => visible(q('#skyPicture svg')) && !all('#sky canvas').some(visible)),
            'SVG alone with reduced motion on ' + what);
          await motion('no-preference');
          await until(paper, 'canvas back on ' + what);
        }
      }
    } finally {
      await send('Emulation.setEmulatedMedia', { features: [] });
    }
  });

  await check('The sky says only what is known, in every state it can be in', async () => {
    const HOUR = 3_600_000;
    // Each state is set on the page the demo data drew, so nothing else changes.
    const set = (change) => evaluate(`(() => {
      window.skyDemo ??= { live: structuredClone(S.live), days: S.days };
      const live = structuredClone(skyDemo.live), at = now(), w = live.window;
      S.days = skyDemo.days;
      (${change})(live, w, at);
      S.live = live; S.connected = !live.offline; SKY.key = ''; renderSky();
    })()`);
    const states = {
      dusk: ['dusk', /minutes?( of light)? left$|h \d+ min( of light)? left$/, /runs out at \d\d:\d\d/, '() => {}'],
      day: ['day', /^Light until \d\d:\d\d$/, /about \d+% is used by then/, '(L, w) => { w.eta_ms = null; w.rate_per_min /= 6; }'],
      still: ['day', /^Light until/, /no pace to go by/, '(L, w) => { w.eta_ms = null; w.rate_per_min = 0; }'],
      reset: ['closed', /^A new day is ready$/, /No 5-hour window is open/, '(L, w, at) => { w.end_ms = at - 1000; }'],
      fresh: ['dusk', /( of light)? left$/, /^2\.0% of this/, `(L, w, at) => { w.start_ms = at - 6 * 60000; w.end_ms = at + ${5 * HOUR} - 6 * 60000; w.pct = 0.02; w.used = w.cap.used * 0.02; w.rate_per_min = w.cap.used / 240; w.eta_ms = at + 235 * 60000; }`],
      night: ['night', /^Dark until \d\d:\d\d$/, /is used up/, '(L, w, at) => { w.cap = { ...w.cap, used: w.used, hit_ms: at - 20 * 60000 }; w.pct = 1; w.eta_ms = at; }'],
      past: ['night', /^Past last( time's)? limit$/, /108% of the usage/, '(L, w, at) => { w.cap.used = w.used / 1.08; w.pct = 1.08; w.eta_ms = at; }'],
      overcast: ['overcast', /^364 requests( so far)?$/, /cannot tell how much light is left/, '(L, w) => { w.cap = null; w.pct = null; w.eta_ms = null; }'],
      codex: ['day', /^Codex( has)? \d+% left$/, /^Of its weekly limit\. Codex's own number/, `(L, w, at) => { w.active = false; w.cap = null; L.codex_limit = { pct: 12, win_min: 10080, resets_ms: at + ${72 * HOUR}, ts: at - ${HOUR} }; }`],
      blind: ['blind', /^No window to show$/, /cannot read Claude Code's transcripts/, '(L, w) => { w.active = false; w.cap = null; L.codex_limit = null; L.health.claude_root_ok = false; L.today.tokens = 0; S.days = { ...S.days, month: [] }; }'],
      reading: ['reading', /^Reading your window$/, /once today's transcripts are read/, '(L) => { L.health.tx_ready = false; }'],
      offline: ['dusk', /( of light)? left$/, /^Not connected\. This is how it stood at/, '(L) => { L.offline = true; }'],
    };
    const crowded = [];
    for (const [viewport, theme] of [[sizes[0], 'light'], [sizes[2], 'dark'], [[1000, 800], 'light'], [[740, 800], 'light'], [[320, 700], 'light']]) {
      await size(...viewport);
      for (const route of ['now', 'spend']) {
        await load('demo', route, theme, { snapshot: 'paper' });
        for (const [name, [kind, title, sub, change]] of Object.entries(states)) {
          await set(change);
          await frames();
          const what = `${name} on ${route} at ${viewport.join('x')}`;
          assert.equal(await attr('#sky', 'data-kind'), kind, what);
          assert.match(await text('#skyTitle'), title, what);
          assert.match(await text('#skySub'), sub, what);
          const problems = (await accessibilityProblems()).filter((problem) => /contrast/.test(problem));
          assert.deepEqual(problems, [], `${what} reads at full contrast`);
          const layout = await dom(() => {
            const sky = q('#sky').getBoundingClientRect(), words = ['#skySay', '#skySub'].map(q).filter(visible).map((el) => el.getBoundingClientRect());
            const suns = all('#skyPicture circle[r]').filter((el) => Number(el.getAttribute('r')) > 5).map((el) => el.getBoundingClientRect());
            const meets = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
            const marks = all('#skyMarks span:not([data-crowded])').map((el) => el.getBoundingClientRect());
            const bars = all('.room-top > *, .room-nav').filter(visible).map((el) => el.getBoundingClientRect());
            return { inside: words.every((say) => say.left >= 0 && say.right <= sky.right + 1 && say.bottom <= sky.bottom + 1),
              sun: suns.some((sun) => words.some((say) => meets(sun, say))), bars: [...bars, ...marks].filter((bar) => words.some((say) => meets(bar, say))).map((bar) => [bar, ...words].map((b) => [b.left, b.top, b.right, b.bottom].map(Math.round))), marks: marks.some((a, i) => marks.some((b, k) => k > i && meets(a, b))),
              wide: document.documentElement.scrollWidth - innerWidth };
          });
          if (layout.sun || layout.marks || layout.wide > 0 || layout.bars.length || !layout.inside) crowded.push(`${what}: ${JSON.stringify(layout)}`);
          if (viewport === sizes[0] || viewport === sizes[2]) await captureScreenshot(`sky-${name}-${route}-${viewport[0]}-${theme}`, viewport, '#sky');
        }
      }
    }
    assert.deepEqual(crowded, [], 'the words, the sun and the times keep clear of each other');
  });

  await check('Every view fits: nothing scrolls sideways, the top bar keeps its gaps and Now fills its height', async () => {
    const wrong = [];
    const spendTabs = ['spend/live', 'spend/days', 'spend/when', 'spend/diet', 'spend/projects', 'spend/ledger'];
    for (const [viewport, theme] of [[sizes[0], 'light'], [sizes[1], 'dark'], [[1101, 800], 'light'], [[1000, 800], 'light'], [[740, 800], 'dark'], [[420, 844], 'light'], [sizes[2], 'dark'], [[320, 700], 'light']]) {
      await size(...viewport);
      const views = [['now'], ['now', { control: '' }], ['agents'], ['spend'], ['prs'], ['board'], ...spendTabs.map((tab) => [tab])];
      for (const [route, query] of views) {
        await load('demo', route, theme, query);
        // Outside the demo its tag is gone and the Control on button takes the place.
        if (query) await dom(() => { q('#demoTag').hidden = true; });
        await evaluate('document.fonts.ready.then(() => true)');
        await frames();
        const found = await dom(() => {
          const out = [], name = (el) => el.id ? '#' + el.id : el.tagName.toLowerCase() + '.' + String(el.className.baseVal ?? el.className).trim().replace(/\s+/g, '.');
          const box = (el) => el.getBoundingClientRect(), round = Math.round;
          // The day timeline is the one thing that may scroll sideways, where it cannot fit.
          for (const el of [document.scrollingElement, ...all('body *')]) {
            const page = el === document.scrollingElement;
            if (!page && (!visible(el) || !/auto|scroll/.test(getComputedStyle(el).overflowX) || el.matches('.when-scroll'))) continue;
            const over = el.scrollWidth - el.clientWidth;
            if (over <= 0) continue;
            const edge = box(el).left + el.clientLeft + el.clientWidth;
            const wide = [...el.querySelectorAll('*')].filter((child) => box(child).width && box(child).right > edge + 0.5).slice(-3);
            out.push(`${name(el)} scrolls sideways by ${over}px: ${wide.map(name).join(', ')}`);
          }
          const bar = all('.room-brand, .room-mobile-brand, .room-summary, .room-actions' + (innerWidth > 690 ? ', .room-nav' : '')).filter(visible)
            .sort((a, b) => box(a).left - box(b).left);
          bar.forEach((el, i) => {
            if (box(el).left < 0 || box(el).right > innerWidth) out.push(`${name(el)} leaves the window`);
            if (i && box(el).left - box(bar[i - 1]).right < 2) out.push(`${name(el)} is ${round(box(el).left - box(bar[i - 1]).right)}px from ${name(bar[i - 1])}`);
          });
          const totals = ['#topAttention', '#topWorking', '#topTokens'].map(q);
          if (new Set(totals.map((el) => getComputedStyle(el).backgroundColor + getComputedStyle(el).color)).size > 1) out.push('The three totals look different');
          totals.forEach((el, i) => {
            if (i && box(el).left - box(totals[i - 1]).right < 6) out.push(`${name(el)} touches ${name(totals[i - 1])}`);
            if (box(el).left < box(q('.room-summary')).left + 6 || box(el).right > box(q('.room-summary')).right - 6) out.push(`${name(el)} leaves its cloud`);
          });
          // A lit lamp glows 4px past its own edge.
          for (const lamp of all('.lamp.on, .lamp.need').filter(visible)) {
            const row = name(lamp.closest('a') || lamp.parentElement);
            let clip = lamp.parentElement;
            while (clip && getComputedStyle(clip).overflowX === 'visible') clip = clip.parentElement;
            if (clip && box(lamp).left - 4 < box(clip).left - 0.5) out.push(`The glow of a lamp in ${row} is cut off`);
            let next = lamp;
            while (!next.nextElementSibling && next !== lamp.closest('a')) next = next.parentElement;
            next = next.nextElementSibling;
            if (next && visible(next) && !next.contains(lamp) && box(next).top < box(lamp).bottom && box(next).bottom > box(lamp).top
              && box(next).left - box(lamp).right < 6) out.push(`A lamp in ${row} touches ${name(next)}`);
          }
          if (visible(q('#nowPage'))) {
            const page = q('#nowPage'), parts = [...page.children].filter(visible);
            parts.forEach((el, i) => {
              const gap = i ? box(el).top - box(parts[i - 1]).bottom : 0;
              if (gap > 24) out.push(`${round(gap)}px empty above ${name(el)}`);
            });
            if (box(q('.now-head')).height > 60) out.push(`The heading row of Now is ${round(box(q('.now-head')).height)}px high`);
            const lists = q('.now-grid');
            if (innerWidth > 1100) {
              const free = page.clientHeight, share = box(lists).height / free;
              if (share < 0.6) out.push(`The lists on Now get ${round(share * 100)}% of its height`);
              for (const panel of all('.now-panel').filter(visible)) if (box(lists).bottom - box(panel).bottom > 1) out.push(`${name(panel)} stops ${round(box(lists).bottom - box(panel).bottom)}px early`);
            }
          }
          return out;
        });
        wrong.push(...found.map((line) => `${route}${query ? ' with control mode' : ''} at ${viewport.join('x')}: ${line}`));
      }
    }
    assert.deepEqual(wrong, [], 'every view fits');
  });

  await check('First light says what was found and opens the dashboard', async () => {
    for (const [viewport, theme] of [[sizes[0], 'light'], [sizes[0], 'dark'], [[1000, 800], 'light'], [[420, 844], 'light'], [sizes[2], 'dark']]) {
      await size(...viewport);
      await load('demo', '', theme);
      assert.ok(!(await visible('#welcome')), 'Demo mode opens straight on the dashboard');
      await load('demo', '', theme, { welcome: '', snapshot: 'paper' });
      await waitVisible('#welcomeOpen');
      const found = () => dom(() => all('#welcomeSources dd').map((el) => el.textContent));
      await until(async () => (await found()).join() === 'Found,Found,Found', 'what was found');
      assert.deepEqual((await accessibilityProblems()).filter((problem) => !/scroll/.test(problem)), [], `First light at ${viewport.join('x')}, ${theme}`);
      assert.ok(await dom(() => q('#welcome').scrollWidth <= q('#welcome').clientWidth), 'nothing runs off the side');
      await captureScreenshot(`first-light-${viewport.join('x')}-${theme}`, viewport);
      const reopen = viewport === sizes[0] && theme === 'light' && !await evaluate('paperMotion.matches');
      if (reopen) assert.ok(await visible('#welcomeSky canvas'), 'The welcome sky draws on first opening');
      await click('#welcomeOpen', async () => !(await visible('#welcome')) && await visible('#nowPage'), 'the dashboard opens');
      if (reopen) {
        await evaluate('openWelcome()');
        await pictureReady();
        assert.ok(await visible('#welcomeSky canvas'), 'The welcome sky draws again in the same document');
        await click('#welcomeOpen', async () => !(await visible('#welcome')), 'the welcome closes again');
      }
    }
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
    const shared = await evaluate(`(() => {
      const day = S.days.days[S.dietDay], tips = day.tips;
      try {
        day.tips = [{ ...tips[0], threads: [{ label: 'Same name', thread: 'one', note: ': 3 rebuilds' },
          { label: 'Same name', thread: 'two', note: ' x2' }, { label: 'CLI <b>session</b>', thread: null, note: '' }] }];
        renderDiet();
        return { links: [...document.querySelectorAll('#diet .tipthread')].map((el) => [el.textContent, el.dataset.thread]),
          line: document.querySelector('#diet .tipwho').textContent };
      } finally { day.tips = tips; renderDiet(); }
    })()`);
    assert.deepEqual(shared, { links: [['Same name', 'one'], ['Same name', 'two']], line: 'Same name: 3 rebuilds, Same name x2, CLI <b>session</b>' },
      'Each thread opens its own day, even when two share a title, and other sessions stay plain text');
  });

  await check('Cost advice shows its saving and how it was worked out', async () => {
    for (const viewport of [sizes[0], [420, 844], sizes[2]]) {
      await size(...viewport);
      await load('demo', 'spend/diet');
      await spendReady();
      const save = '#diet .tipsave';
      await waitVisible(save);
      const rows = await dom(() => all('#diet .tiprow').map((row) => ({ kind: row.dataset.kind, advice: row.querySelector('h3').textContent,
        save: row.querySelector('.tipsave')?.textContent, how: row.querySelector('.tipsave')?.dataset.tip, threads: row.querySelectorAll('.tipthread').length,
        fits: row.scrollWidth <= row.clientWidth + 1 })));
      assert.deepEqual(rows.map((row) => row.kind), ['context', 'cold', 'concurrency'], 'Biggest saving first');
      for (const row of rows) {
        assert.ok(row.advice && row.threads, `${row.kind} says what to do and links its threads`);
        assert.match(row.save, /^saves (about|up to) \$[\d.,]+ a week$/);
        assert.match(row.how, /That day:.*A week:.*list prices/);
        assert.ok(row.how.includes(row.save.match(/\$[\d.,]+/)[0]), `${row.kind} explains the same figure it shows`);
        assert.ok(row.fits, `${row.kind} fits at ${viewport[0]}`);
      }
      const shown = () => dom(() => q('#tip').classList.contains('show') && q('#tip').textContent);
      const inside = () => dom(() => { const box = q('#tip').getBoundingClientRect(); return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight; });
      // Focused from the keyboard, then hidden with Escape, then opened with a click.
      await key('Tab', 9);
      await dom((selector) => q(selector).focus(), save);
      await until(async () => /How this is worked out/.test(await shown()), 'focus opens the explanation');
      assert.ok(await inside(), `The explanation stays on screen at ${viewport[0]}`);
      assert.equal(await dom((selector) => document.getElementById(q(selector).getAttribute('aria-describedby')).textContent.startsWith('How this is worked out'), save), true);
      await key('Escape', 27);
      assert.equal(await shown(), false, 'Escape hides it');
      await click(save, async () => /How this is worked out/.test(await shown()), 'a click opens the explanation');
      assert.ok(await inside(), `The clicked explanation stays on screen at ${viewport[0]}`);
      // A live update redraws the list without taking focus away.
      assert.equal(await evaluate(`(() => {
        const day = S.days.days[S.dietDay], tips = day.tips, old = document.activeElement;
        try {
          day.tips = tips.map((t) => ({ ...t, text: t.text + ' now' }));
          renderDiet();
          return document.activeElement !== old && document.activeElement.textContent === old.textContent;
        } finally { day.tips = tips; renderDiet(); }
      })()`), true, 'Focus stays on the same saving');
    }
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
    await evaluate(`location.hash = '#/prs?state=nope'`);
    await until(() => visible('#routeNotice'), 'unknown PR filter notice');
    await dom(() => q('#prsFilter-open').focus());
    await press('Enter');
    await until(async () => (await attr('#prsFilter-open', 'aria-pressed')) === 'true', 'Enter on a PR filter');
    assert.equal(await evaluate('document.activeElement?.id'), 'prsFilter-open', 'The PR filter keeps keyboard focus');
    assert.ok(!(await visible('#routeNotice')), 'Choosing a filter clears the unknown filter notice');
    await click('#prsFilter-all', async () => (await rows()) === total, 'all PRs after the keyboard filter');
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

  await check('PR rows, Agent details and Board cards show recorded checks and review state', async () => {
    const marks = (selector) => dom((sel) => all(sel).filter(visible).map((el) =>
      [...el.querySelectorAll('.prb')].map((mark) => mark.textContent.trim().replace(/^\S+\s+/, ''))), selector);
    const tips = (selector) => dom((sel) => all(`${sel} .prb`).filter(visible).every((mark) => /T3 (last looked|found|recorded)/.test(mark.title)), selector);
    await size(...sizes[0]);
    await load('demo', 'prs');
    await routeReady('prs');
    const shown = await dom(() => Object.fromEntries(all('#prsPage .prs-row').map((row) => [row.querySelector('strong').textContent.split(' ')[0],
      [...row.querySelectorAll('.pr-marks .prb')].map((mark) => mark.textContent.trim().replace(/^\S+\s+/, ''))])));
    assert.deepEqual(shown['#60'], ['checks fail', 'changes asked']);
    assert.deepEqual(shown['#57'], ['checks running', 'needs review']);
    assert.deepEqual(shown['#61'], ['checks pass', 'needs review']);
    assert.deepEqual(shown['#39'], ['checks fail'], 'A state T3 did not record is left out');
    assert.deepEqual(shown['#42'], [], 'A pull request without a state promises nothing about its checks');
    assert.ok(await tips('#prsPage .prs-row'), 'Each badge explains itself');
    for (const [filter, numbers] of [['failing', ['#60']], ['review', ['#57', '#61']]]) {
      const chip = `#prsFilter-${filter}`;
      await click(chip, async () => (await attr(chip, 'aria-pressed')) === 'true' && (await count('#prsPage .prs-row')) === numbers.length, `${filter} PR filter`);
      assert.equal(await evaluate('location.hash'), `#/prs?state=${filter}`);
      assert.equal(await text(`${chip} .num`), String(numbers.length));
      assert.deepEqual(await dom(() => all('#prsPage .prs-row strong').map((el) => el.textContent.split(' ')[0]).sort()), numbers);
    }
    const agent = demo.cards.find((card) => card.prs?.some((pr) => pr.n === 60));
    await load('demo', `agents?${new URLSearchParams({ family: agent.root_id, agent: agent.id })}`);
    await waitVisible('#agentDetail [data-agent-pr-list]');
    assert.deepEqual(await marks('#agentDetail .agent-prs li'), [['checks fail', 'changes asked'], ['checks pass', 'approved']]);
    assert.ok(await tips('#agentDetail .agent-prs'));

    await load('demo', 'board');
    await routeReady('board');
    const card = `#boardLanes [data-board-card=${JSON.stringify(agent.id)}]`;
    assert.deepEqual(await marks(`${card} .board-marks`), [['checks fail', 'changes asked']]);
    assert.match(await attr(card, 'aria-label'), /, In review, .*checks fail, changes asked$/);
    assert.ok(await dom(() => all('#boardLanes .board-marks').every((el) => el.closest('[data-board-card]').dataset.status === 'review')),
      'Only cards in review carry the states');

    // Several open pull requests, words WAMT does not know and markup in a state.
    const api = 'acme/acme-api', web = 'acme/acme-web';
    const prs = [{ n: 70, repo: web, checks: null, review: null }, { n: 71, repo: api, checks: 'SUCCESS', review: null },
      { n: 72, repo: api, checks: 'constructor', review: '<b>odd</b>' }, { n: 73, repo: api, checks: null, review: 'APPROVED' },
      { n: 74, repo: api, checks: 'PENDING', review: 'REVIEW_REQUIRED' }, { n: 71, repo: web, checks: 'failure', review: null }];
    const other = demo.cards.find((item) => item.prs && item.id !== agent.id);
    fixture = encode({ ...demo, cards: demo.cards.map((item) => item.id === agent.id ? { ...item, prs }
      : item.id === other.id ? { ...item, prs: [{ n: 80, repo: api, checks: null, review: null }, { n: 81, repo: api, checks: 'passing', review: null }] } : item),
      prs: demo.prs.map((pr) => ({ ...pr, checks: 'passing', review: null })) });
    try {
      await load('demo', 'board');
      await routeReady('board');
      const read = (id) => dom((sel) => all(`${sel} .board-marks`).map((el) => el.textContent.replace(/\s+/g, ' ').trim()),
        `#boardLanes [data-board-card=${JSON.stringify(id)}]`);
      const lines = await read(agent.id);
      assert.equal(lines.length, 4);
      assert.match(lines[0], /^acme-web#71\W+checks fail$/, 'Failing checks come first, and the repository tells two #71 apart');
      assert.match(lines[1], /^acme-api#71\W+checks pass$/);
      assert.match(lines[2], /^acme-api#72\W+checks constructor\W+<b>odd<\/b>$/, 'An unknown state shows its own words, as text');
      assert.equal(lines[3], '2 more');
      assert.match(await attr(card, 'aria-label'), /PR acme-web#71 checks fail, PR acme-api#71 checks pass, .*2 more PRs$/);
      const partly = await read(other.id);
      assert.equal(partly.length, 1);
      assert.match(partly[0], /^#81\W+checks pass$/, 'With two open and one recorded, the card says which one');
      await load('demo', 'prs?state=failing');
      await waitVisible('#prsPage .prs-empty');
      assert.match(await text('#prsPage .prs-empty'), /^No open pull requests with failing checks\./);
      await click('#prsPage .prs-empty button', async () => (await count('#prsPage .prs-row')) === demo.prs.length, 'Show all from an empty filter');
      assert.equal(await evaluate('document.activeElement?.id'), 'prsFilter-all');
    } finally {
      fixture = undefined;
    }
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
    assert.equal(await evaluate('document.activeElement?.dataset.copy'), '0', 'Closing returns focus to the copy button');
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

  await check('A transcripts folder that cannot be read is named on Now and under every Spend tab', async () => {
    const missing = 'its folder is missing', notFolder = 'its path is not a folder', closed = 'its folder cannot be opened';
    const states = [
      [{ claude: 'missing' }, { 'Claude Code': missing }],
      [{ claude: 'not a folder' }, { 'Claude Code': notFolder }],
      [{ codex: 'missing' }, { Codex: missing }],
      [{ codex: 'not a folder' }, { Codex: notFolder }],
      [{ claude: 'unreadable', codex: 'missing' }, { 'Claude Code': closed, Codex: missing }],
      [{ claude: 'missing', codex: 'missing', t3: 'database file not found' }, { 'Claude Code': missing, Codex: missing }],
    ];
    const fits = async (what) => assert.ok(await dom(() => document.documentElement.scrollWidth <= innerWidth + 1), `${what} fits the width`);
    for (const viewport of [sizes[0], sizes[2]]) {
      for (const theme of ['light', 'dark']) {
        await size(...viewport);
        await load('demo', 'now', theme);
        assert.equal(await visible('#banner'), false, 'Readable folders show no banner');
        for (const [state, faults] of states) {
          await showFolders(state);
          const what = `${JSON.stringify(state)} at ${viewport.join('x')}, ${theme}`;
          assert.ok(await visible('#banner'), `${what} shows the banner`);
          assert.equal(await visible('#nowPage [data-t3-notice]'), !!state.t3, `${what}: the T3 message`);
          const banner = await text('#banner');
          for (const [app, why] of Object.entries(faults)) assert.ok(banner.includes(`Can't read ${app} usage: ${why}.`), `${what}: ${banner}`);
          for (const app of ['Claude Code', 'Codex']) if (!faults[app]) assert.ok(!banner.includes(`read ${app} usage`), `${what} names only the folder at fault: ${banner}`);
          assert.ok(!banner.includes('T3'), `${what} leaves T3 to its own message: ${banner}`);
          assert.ok(!/token figures still update/i.test(banner), `${what} promises no token figures: ${banner}`);
          const box = await dom(() => {
            const el = q('#banner'), { height } = el.getBoundingClientRect();
            return { height, clipped: el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1,
              overlaps: q('.now-grid').getBoundingClientRect().top < el.getBoundingClientRect().bottom };
          });
          assert.ok(!box.clipped && !box.overlaps, `${what}: the banner shows all of its text above the panels`);
          assert.ok(box.height <= viewport[1] / 3, `${what}: the banner takes ${Math.round(box.height)}px`);
          await fits(what);
        }
        const problems = (await accessibilityProblems()).filter((problem) => /banner|contrast/.test(problem));
        assert.deepEqual(problems, [], 'The banner reads at full contrast');
        await showFolders({ codex: 'missing', t3: 'database file not found' });
        assert.match(await text('#nowPage [data-t3-notice]'), /Spend still works from Claude Code transcripts\./, 'The folder that can be read still counts');
        await showFolders({ t3: 'database file not found' });
        assert.ok(!(await visible('#banner')), 'A T3 fault alone needs no banner');
        await showFolders({});
      }
      await load('demo', 'spend');
      await spendReady();
      for (const hash of await spendTabs()) {
        await openSpendTab(hash);
        assert.equal(await count('#foot .foot-fault'), 0, `${hash} starts with no fault`);
        for (const [state, faults] of states) {
          await showFolders(state);
          const what = `${hash} with ${JSON.stringify(state)} at ${viewport.join('x')}`;
          assert.equal(await count('#foot .foot-fault'), Object.keys(faults).length, what);
          for (const [app, why] of Object.entries(faults)) assert.ok((await text('#foot')).includes(`New ${app} usage is not counted: ${why}.`), what);
          const foot = await dom(() => q('#foot').getBoundingClientRect().height);
          assert.ok(foot <= viewport[1] / 8, `${what}: the line takes ${Math.round(foot)}px`);
          assert.ok(await dom(() => all('#foot .foot-fault').every((el) => el.getBoundingClientRect().bottom <= innerHeight)), `${what} stays in sight`);
          await fits(what);
        }
        await showFolders({});
      }
    }
  });

  await check('Without T3 every view that needs it says the same thing, and recovers by itself', async () => {
    const notices = new Set();
    for (const [viewport, theme] of [[sizes[0], 'light'], [sizes[2], 'dark']]) {
      await size(...viewport);
      for (const route of ['now', 'agents', 'spend/live', 'prs', 'board']) {
        const page = route === 'spend/live' ? '#spendLive' : pages[route];
        const what = `${route} at ${viewport[0]}`;
        await load('demo', route, theme);
        await routeReady(routeName(route), 'demo');
        const before = await text('.room-summary');
        await showFolders({ t3: 'database file not found' });
        const notice = `${page} [data-t3-notice]`;
        assert.ok(await visible(notice), `${what} shows the message`);
        notices.add(await html(notice));
        assert.equal(await count('[data-t3-notice]'), 1, `${what} shows it once`);
        const head = await dom(() => ['#topAttention', '#topWorking'].map((id) => [q(id).querySelector('b').textContent, q(id).textContent, q(id).dataset.tip]));
        for (const [figure, said, tip] of head) {
          assert.equal(figure, '-', `${what} does not count what it cannot read`);
          assert.match(said, /not known while T3 cannot be read$/, what);
          assert.match(tip, /T3 Code's database/, what);
        }
        assert.match(await text('#topTokens b'), /^[\d.]+[KMB]$/, `${what} keeps the token total`);
        assert.equal(await evaluate('document.title'), 'Who Ate My Tokens');
        const says = await dom((selector) => q(selector).innerText, page);
        assert.ok(!/banner above|Nothing needs you|Select an agent|Could not (load|read (pull|board))/.test(says), `${what}: ${says}`);
        if (route === 'agents') assert.equal(await count('#agentFamily, #agentSearch, #agentPanel'), 0, 'Nothing to pick, so no pickers');
        assert.ok(await dom(() => document.documentElement.scrollWidth <= innerWidth + 1), `${what} fits the width`);
        assert.deepEqual(await accessibilityProblems(), [], what);
        await showFolders({});
        await until(async () => (await text('.room-summary')) === before, `${what}: the header comes back`);
        assert.equal(await count('[data-t3-notice]'), 0, `${what}: the message goes`);
        // A phone shows one column of the Board, so any card will do.
        await until(() => count({ now: '#attentionTickets .attention-card', agents: agentRows, 'spend/live': '#board [data-thread]',
          prs: '#prsPage .prs-row', board: boardCards }[route]), `${what}: the view comes back`);
      }
    }
    assert.equal(notices.size, 1, 'Every view shows the same message');
    const [said] = notices;
    assert.match(said, /database file not found/);
    assert.match(said, /WAMT_T3_DB/);
    assert.match(said, /href="\/\?demo"/);
    assert.match(said, /Spend still works from Claude Code and Codex transcripts/);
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
      await until(() => titlesMatch([agents[1].title]), 'A phone opens on the stage that waits for you');
      assert.equal(await attr(windowButton('today'), 'aria-selected'), 'true');
      assert.equal(await attr(stage('waiting'), 'aria-pressed'), 'true');
      await click(stage('working'), () => titlesMatch([agents[0].title]), 'phone Working stage shows its card');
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
      await click(windowButton('week'), async () => (await attr(windowButton('week'), 'aria-selected')) === 'true' &&
        await titlesMatch([agents[2].title, agents[3].title]), 'Seven days includes a two-day-old card');
      await click(windowButton('today'), async () => (await attr(windowButton('today'), 'aria-selected')) === 'true' &&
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

  await check('A phone Board counts each column, opens on the one that needs you and skips empty projects', async () => {
    const stages = ['working', 'waiting', 'review', 'done', 'error'];
    const button = (name) => `#boardPage button[data-board-stage="${name}"]`;
    const read = () => dom((names) => {
      const lanes = all('#boardProjects > .board-lane');
      return { counts: Object.fromEntries(names.map((name) => [name, Number(q(`#boardPage button[data-board-stage="${name}"] b`).textContent)])),
        names: names.map((name) => q(`#boardPage button[data-board-stage="${name}"]`).textContent), pressed: all('button[data-board-stage][aria-pressed="true"]').map((el) => el.dataset.boardStage),
        height: Math.min(...all('button[data-board-stage]').map((el) => el.getBoundingClientRect().height)), cards: all('#boardLanes [data-board-card]').filter(visible).map((el) => el.dataset.status),
        lanes: lanes.length, shown: lanes.filter(visible).map((lane) => [lane.open, Number(lane.querySelector('.board-lane-here').textContent), lane.querySelectorAll('[data-board-card]').length && [...lane.querySelectorAll('[data-board-card]')].filter(visible).length]),
        left: all('#boardLeftOut').filter(visible)[0]?.textContent || '', empty: all('.board-cell').filter(visible).filter((cell) => !cell.querySelector('[data-board-card]')).length,
        wide: Math.max(q('.board-stages').scrollWidth - q('.board-stages').clientWidth, document.documentElement.scrollWidth - innerWidth) };
    }, stages);
    const statuses = (list, from) => Object.fromEntries(stages.map((name) => [name, list.filter((card) => card.status === name &&
      (name !== 'done' || card.activity >= from) && (name !== 'error' || (card.error_at ?? card.activity) >= from)).length]));
    try {
      for (const width of [390, 420]) {
        fixture = undefined;
        await size(width, 844);
        await load('demo', 'board');
        await until(() => count(boardCards), 'cards in the open column');
        const first = await read();
        const from = await evaluate('boardDayStart(BOARD.data)');
        assert.deepEqual(first.pressed, ['waiting'], 'It opens where agents wait');
        assert.deepEqual(first.counts, statuses(demo.cards, from), 'Each button counts its cards');
        assert.equal(first.names[1], 'Waiting 3 agents waiting for you', 'The name says what the number means');
        assert.ok(first.height >= 40, `The buttons are ${first.height} px tall`);
        for (const name of stages) {
          if ((await attr(button(name), 'aria-pressed')) !== 'true') await click(button(name), async () => (await attr(button(name), 'aria-pressed')) === 'true', `${name} column`);
          const at = await read();
          assert.ok(at.cards.every((status) => status === name));
          assert.equal(at.cards.length, at.shown.reduce((sum, [open, , cards]) => sum + (open ? cards : 0), 0));
          assert.equal(at.shown.reduce((sum, [, here]) => sum + here, 0), at.counts[name], `${name}: the projects shown add up to the button`);
          assert.ok(at.shown.every(([open, here, cards]) => here > 0 && (!open || cards === here)), `${name}: every project shown has a card`);
          assert.equal(at.empty, 0, 'No project takes a row to say it has nothing');
          const without = at.lanes - at.shown.length;
          assert.ok(without > 0);
          assert.equal(at.left, `${without} project${without === 1 ? '' : 's'} without a card in this column ${without === 1 ? 'is' : 'are'} left out.`);
          assert.ok(at.wide <= 0, `${at.wide} px too wide`);
        }
        // Your own choice stays, through live updates and other views.
        await click(button('done'), async () => (await attr(button('done'), 'aria-pressed')) === 'true', 'Done column');
        await evaluate('drawControlBoard({ ...BOARD.data, cards: [...BOARD.data.cards] })');
        await click(nav('now'), () => visible('#nowPage'), 'Now');
        await click(nav('board'), () => visible('#boardPage'), 'back to the Board');
        assert.deepEqual((await read()).pressed, ['done']);
        // Without a waiting agent it opens on errors, and without those on working ones.
        for (const [gone, opens] of [[['waiting'], 'error'], [['waiting', 'error'], 'working'], [stages, 'working']]) {
          fixture = encode({ ...demo, cards: demo.cards.filter((card) => !gone.includes(card.status)) });
          await load('demo', 'board');
          await until(async () => (await evaluate('BOARD.data?.cards.length')) === demo.cards.filter((card) => !gone.includes(card.status)).length, 'the fixture');
          await frames();
          const at = await read();
          assert.deepEqual(at.pressed, [opens]);
          if (gone === stages) assert.equal(at.left, 'No cards in this column.');
        }
      }
      // It moves only when you open the Board, never under your eyes.
      fixture = undefined;
      await load('demo', 'board');
      await until(() => count(boardCards), 'cards in the open column');
      await evaluate(`drawControlBoard({ ...BOARD.data, cards: BOARD.data.cards.filter((card) => card.status !== 'waiting') })`);
      assert.deepEqual((await read()).pressed, ['waiting']);
      // A wide screen keeps every column, project and count, and none of this.
      await size(...sizes[0]);
      await frames();
      assert.deepEqual(await dom(() => [all('.board-stages, .board-lane-here, #boardLeftOut').filter(visible).length,
        all('#boardProjects > .board-lane').filter((lane) => !visible(lane)).length, all('.board-lane[open]')[0].querySelectorAll('.board-cell').length]), [0, 0, 5]);
    } finally { fixture = undefined; }
  });

  await check('Board separators stay aligned and empty cells stay quiet while scrolling', async () => {
    fixture = syntheticBody;
    try {
      for (const viewport of viewports) {
        await size(...viewport);
        await load('synthetic', 'board');
        await until(() => count(boardCards), 'cards on the Board');
        const layout = await dom(() => {
          const scroller = q('#boardLanes');
          const header = q('.board-colheads');
          const lane = all('.board-lane[open]').find(visible).querySelector('.board-cells');
          const cells = [...lane.children].filter(visible);
          const scrollerTop = scroller.getBoundingClientRect().top;
          scroller.scrollTop = 75;
          const rects = [...header.children].map((el) => el.getBoundingClientRect());
          const near = (a, b) => Math.abs(a - b) <= 0.5;
          const edges = cells.every((cell, i) => {
            const rect = cell.getBoundingClientRect(), head = rects[i];
            return near(rect.left, head.left) && near(rect.width, head.width) &&
              near(rect.bottom, lane.getBoundingClientRect().bottom);
          });
          // Desktop empty cells carry no text; the column heading already names them.
          const empties = cells.filter((cell) => cell.hasAttribute('data-empty'));
          const quiet = empties.length > 0 && empties.every((cell) => !cell.textContent.trim() &&
            getComputedStyle(cell, '::before').content === 'none');
          const mobile = cells.length === 1 && !visible(header);
          return mobile ? {
            mobile, aligned: near(cells[0].getBoundingClientRect().width, lane.clientWidth),
            separators: getComputedStyle(lane).borderTopWidth === '2px' && getComputedStyle(cells[0]).borderLeftWidth === '0px',
          } : {
            mobile, aligned: edges && quiet, sticky: scroller.scrollTop > 0 && near(header.getBoundingClientRect().top, scrollerTop),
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

  // Accessibility. The browser's own accessibility tree gives the names, and the
  // page is measured for contrast, target size and scroll boxes keys cannot reach.
  async function accessibilityProblems() {
    const named = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'spinbutton', 'checkbox', 'tab', 'tablist',
      'tabpanel', 'option', 'listbox', 'menu', 'menuitem', 'image', 'img', 'dialog', 'heading', 'columnheader']);
    const { nodes } = await send('Accessibility.getFullAXTree');
    const unnamed = nodes.filter((node) => !node.ignored && named.has(node.role?.value) && !node.name?.value?.trim())
      .map((node) => `${node.role.value} without a name`);
    const page = await dom(() => {
      const problems = [];
      const label = (el) => (el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}${el.classList.length ? '.' + [...el.classList].join('.') : ''}`) +
        ` "${(el.textContent || '').trim().slice(0, 24)}"`;
      const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      const rgba = (color) => {
        canvas.clearRect(0, 0, 1, 1);
        canvas.fillStyle = color;
        canvas.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
        return [r, g, b, a / 255];
      };
      const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
      const ground = rgba(getComputedStyle(document.documentElement).getPropertyValue('--ground'));
      const behind = (el) => {
        const layers = [];
        for (let node = el; node && node !== document.body; node = node.parentElement) {
          const color = rgba(getComputedStyle(node).backgroundColor);
          if (color[3]) layers.push(color);
          if (color[3] === 1) break;
        }
        return layers.reduceRight((under, top) => over(top, under), ground);
      };
      // Words on the sky have several colors behind them, and each one counts.
      const strips = all('#sky [data-strip]').map((strip) => ({ box: strip.getBoundingClientRect(), fill: rgba(strip.getAttribute('fill')) }));
      const grounds = (el) => {
        const sky = el.closest('[data-tone]');
        if (!sky) return [behind(el)];
        const layers = [];
        for (let node = el; node; node = node.parentElement) {
          const color = rgba(getComputedStyle(node).backgroundColor);
          if (color[3]) layers.push(color);
          if (color[3] === 1) return [layers.reduceRight((under, top) => over(top, under))];
          if (node === sky) break;
        }
        const { left, right } = el.getBoundingClientRect();
        const under = strips.filter(({ box }) => box.right > left && box.left < right).map(({ fill }) => fill);
        return (under.length ? under : [ground]).map((fill) => layers.reduceRight((low, top) => over(top, low), fill));
      };
      const light = (color) => {
        const [r, g, b] = color.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ratio = (a, b) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
      // An open dialog makes everything outside it inert.
      const modal = q('dialog:modal');
      const shown = (el) => visible(el) && !el.closest('[hidden], [inert]') && (!modal || modal.contains(el)) && !/inset\(50%\)/.test(getComputedStyle(el).clipPath);
      const seen = new Set();
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const el = walker.currentNode.parentElement;
        if (!/[\p{L}\p{N}]/u.test(walker.currentNode.data) || seen.has(el) || el.closest('script, style, svg, #tip, option')) continue;
        seen.add(el);
        if (!shown(el) || [...document.querySelectorAll('.vh, .room-sr, .attention-notice')].some((hide) => hide.contains(el))) continue;
        const style = getComputedStyle(el);
        let alpha = 1;
        for (let node = el; node; node = node.parentElement) alpha *= Number(getComputedStyle(node).opacity);
        const ink = rgba(style.color);
        const got = Math.min(...grounds(el).map((under) => ratio(over([ink[0], ink[1], ink[2], ink[3] * alpha], under), under)));
        const px = parseFloat(style.fontSize);
        const need = px >= 24 || px >= 18.66 && Number(style.fontWeight) >= 700 ? 3 : 4.5;
        if (got < need - 0.005) problems.push(`contrast ${got.toFixed(2)} on ${label(el)}`);
      }
      const targets = all('a[href], button, input, select, summary, [role="tab"], [role="menuitem"], [role="option"], [tabindex="0"]')
        .filter((el) => shown(el) && !el.closest('[aria-hidden="true"]') && getComputedStyle(el).display !== 'inline')
        .map((el) => {
          // A row at the edge of its scroll box, or past it, only seems to be
          // beside what lies outside, such as the fixed phone tab bar.
          let scroller = el.parentElement;
          while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
          const box = el.getBoundingClientRect(), view = scroller?.getBoundingClientRect();
          return { el, box, scroller, inView: !view || (box.top + box.bottom) / 2 > view.top + 12 && (box.top + box.bottom) / 2 < view.bottom - 12 };
        });
      for (const { el, box, scroller, inView } of targets) {
        if (box.width >= 23.5 && box.height >= 23.5) continue;
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        const near = targets.find((other) => other.el !== el && !other.el.contains(el) && !el.contains(other.el) &&
          (other.scroller === scroller || other.inView && inView) &&
          Math.hypot(Math.max(other.box.left - x, 0, x - other.box.right), Math.max(other.box.top - y, 0, y - other.box.bottom)) < 11.5);
        if (near) problems.push(`target ${Math.round(box.width)}x${Math.round(box.height)} on ${label(el)} beside ${label(near.el)}`);
      }
      const stops = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';
      for (const el of all('body *')) {
        if (!shown(el)) continue;
        const style = getComputedStyle(el);
        const scrolls = /auto|scroll/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1 ||
          /auto|scroll/.test(style.overflowX) && el.scrollWidth > el.clientWidth + 1;
        if (scrolls && !el.matches(stops) && ![...el.querySelectorAll(stops)].some(shown)) problems.push(`keys cannot scroll ${label(el)}`);
      }
      for (const el of all('[role="list"] > [tabindex]:not([role="listitem"]), [role="listbox"] button:not([aria-hidden="true"])')) problems.push(`${label(el)} does not belong in its list`);
      const ids = all('[id]').map((el) => el.id);
      for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) problems.push(`duplicate id ${id}`);
      for (const name of ['aria-controls', 'aria-labelledby', 'aria-describedby', 'aria-activedescendant']) {
        for (const el of all(`[${name}]`).filter(shown)) for (const id of el.getAttribute(name).split(/\s+/)) {
          if (id && !document.getElementById(id)) problems.push(`${name} of ${label(el)} points at missing ${id}`);
        }
      }
      const headings = all('h1, h2, h3, h4, h5, h6').filter((el) => visible(el) && !el.closest('[inert]'));
      const main = headings.filter((el) => el.closest('main')).map((el) => Number(el.tagName[1]));
      if (!q('#drill:not([hidden])') && main.filter((level) => level === 1).length !== 1) problems.push('the view needs exactly one h1');
      main.forEach((level, i) => { if (i && level > main[i - 1] + 1) problems.push(`heading jumps from h${main[i - 1]} to h${level}`); });
      for (const list of all('[role="tablist"]').filter(shown)) {
        const tabs = [...list.querySelectorAll('[role="tab"]')];
        const on = tabs.filter((tab) => tab.getAttribute('aria-selected') === 'true');
        if (on.length !== 1 || tabs.filter((tab) => tab.tabIndex === 0).length !== 1 || on[0].tabIndex !== 0) problems.push(`tabs of ${label(list)}`);
        const panel = document.getElementById(on[0]?.getAttribute('aria-controls'));
        if (panel?.getAttribute('role') !== 'tabpanel' || panel.getAttribute('aria-labelledby') !== on[0].id) problems.push(`tab panel of ${label(list)}`);
      }
      const current = all('.room-nav [aria-current="page"]');
      if (current.length !== 1 || current[0].dataset.route !== ROOM.route.name) problems.push('aria-current in the navigation');
      return problems;
    });
    return [...unnamed, ...page];
  }

  // Tab from the top of the document until the stops repeat or run out.
  // An open sheet keeps the focus it took.
  async function focusOrder(sheet) {
    const stops = [];
    await dom((inside) => {
      window.focusSeen = new Set();
      if (inside) return;
      document.body.tabIndex = -1;
      document.body.focus({ preventScroll: true });
      document.body.removeAttribute('tabindex');
    }, sheet);
    for (let i = 0; i < 250; i++) {
      await key('Tab', 9);
      const stop = await dom(() => {
        const el = document.activeElement;
        if (!el || el === document.body || el === document.documentElement || focusSeen.has(el)) return null;
        focusSeen.add(el);
        const style = getComputedStyle(el);
        const row = el.id === 'agentList' && q('.agent-line:has(.agent-row[data-cursor])');
        const ring = [style, row && getComputedStyle(row)].filter(Boolean)
          .filter((s) => s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2).length;
        const box = el.getBoundingClientRect();
        return { ring, inView: box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth,
          name: (el.id ? `#${el.id}` : [...el.classList][0] ? `.${[...el.classList][0]}` : el.tagName.toLowerCase()),
          text: (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24) };
      });
      if (!stop) return { stops, ended: true };
      stops.push(stop);
    }
    return { stops, ended: false };
  }

  const accessibleViews = [
    ['Now', 'now'], ['Now, menu open', 'now', async () => {
      await click('#attentionTickets .attention-more', () => count('#attentionTickets [role="menuitem"]'), 'menu opens');
    }],
    ['Now, rules open', 'now', async () => {
      await click('#rulesBtn', () => visible('#rulesPanel'), 'alert rules open');
    }],
    ['Agents', 'agents'], ['Agents, history', 'agents', () => switchView('history')], ['Agents, one open', 'agents', openAgent],
    ...['overview', 'live', 'days', 'when', 'diet', 'projects', 'ledger'].map((tab) => [`Spend ${tab}`, `spend/${tab}`]),
    ['PRs', 'prs'],
    ...['today', 'week'].map((span) => [`Board ${span}`, 'board', async () => {
      if (span === 'week') await click('[data-board-window="week"]', async () => (await attr('[data-board-window="week"]', 'aria-selected')) === 'true', 'Seven days');
      await dom(() => { for (const lane of all('#boardLanes details.board-lane')) lane.open = true; });
      await frames();
    }]),
    ['Drill-down', 'spend/diet', async () => {
      await click('#diet .tipthread', () => visible('#drillTitle'), 'drill-down opens');
    }],
  ];
  for (const theme of ['light', 'dark']) {
    for (const viewport of [sizes[0], sizes[2]]) {
      await check(`Accessibility basics, ${theme} at ${viewport.join('x')}`, async () => {
        const found = [];
        await send('Accessibility.enable');
        for (const [name, route, prepare] of accessibleViews) {
          await size(...viewport);
          await load('demo', route, theme);
          await routeReady(routeName(route), 'demo');
          if (prepare) await prepare();
          await evaluate('document.fonts.ready.then(() => true)');
          await until(() => evaluate("document.getAnimations().every((item) => item.effect.getTiming().iterations !== 1 || item.playState === 'finished')"),
            `${name} opening motion to end`);
          await frames();
          const problems = await accessibilityProblems();
          found.push(...[...new Set(problems)].map((problem) => `${name}: ${problem}`));
        }
        await send('Accessibility.disable');
        assert.equal(found.length, 0, `${found.length} problems\n${found.join('\n')}`);
      });
    }
  }

  for (const [viewport, theme] of [[sizes[0], 'light'], [sizes[2], 'dark']]) {
    await check(`Tab reaches every view in order with a visible ring at ${viewport.join('x')}`, async () => {
      const found = [];
      for (const [name, route, prepare] of accessibleViews.filter(([name]) => !['Now, menu open', 'Board week', 'Drill-down'].includes(name))) {
        await size(...viewport);
        await load('demo', route, theme);
        await routeReady(routeName(route), 'demo');
        if (prepare) await prepare();
        const sheet = await dom(() => q('#agentDetail').getAttribute('role') === 'dialog');
        const { stops, ended } = await focusOrder(sheet);
        report.focusOrder ??= {};
        report.focusOrder[`${name} ${viewport[0]}`] = stops.map((stop) => `${stop.name} ${stop.text}`);
        console.log(`Focus order, ${name} at ${viewport[0]}: ${stops.map((stop) => stop.text || stop.name).join(' > ')}`);
        if (!ended) found.push(`${name}: Tab never ends`);
        if (!sheet && stops[0]?.name !== '#skipLink') found.push(`${name}: the skip link is not the first stop`);
        if (sheet && stops.some((stop) => ['#skipLink', '#agentSearch', '#themeBtn'].includes(stop.name))) found.push(`${name}: Tab leaves the open sheet`);
        for (const stop of stops) {
          if (stop.ring !== 1) found.push(`${name}: ${stop.ring} rings on ${stop.name} "${stop.text}"`);
          if (!stop.inView) found.push(`${name}: ${stop.name} "${stop.text}" takes focus out of sight`);
        }
      }
      assert.equal(found.length, 0, `${found.length} problems\n${found.join('\n')}`);
    });
  }

  await check('Skip link, view changes and tabs work from the keyboard', async () => {
    const focused = () => evaluate('document.activeElement?.id');
    await size(...sizes[0]);
    await load('demo', 'prs');
    await routeReady('prs');
    await key('Tab', 9);
    assert.equal(await focused(), 'skipLink', 'The skip link is the first stop');
    assert.ok(await dom(() => q('#skipLink').getBoundingClientRect().width > 100), 'It shows while focused');
    await press('Enter');
    await until(async () => (await focused()) === 'prsHeading', 'the skip link moves to the page heading');
    assert.equal(await evaluate('location.hash'), '#/prs', 'The skip link leaves the route alone');
    for (const [route, title] of [['now', 'nowTitle'], ['agents', 'agentsTitle'], ['spend', 'spendTitle'], ['prs', 'prsHeading'], ['board', 'boardTitle']]) {
      await openRoute(route);
      assert.equal(await focused(), title, `${route} moves focus to its heading`);
      assert.equal(await evaluate('scrollY'), 0, `${route} does not scroll`);
    }
    // The Board is open. Its days are tabs over the lanes.
    const on = (selector) => dom((sel) => document.activeElement === q(sel) && q(sel).getAttribute('aria-selected') === 'true', selector);
    await dom(() => q('[data-board-window="today"]').focus());
    await key('ArrowRight', 39);
    assert.ok(await on('[data-board-window="week"]'), 'Right selects Seven days');
    await key('Home', 36);
    assert.ok(await on('[data-board-window="today"]'), 'Home selects Today');
    await openRoute('agents', () => agentsReady('demo'));
    await dom(() => q('[data-agent-view="running"]').focus());
    await key('ArrowRight', 39);
    assert.ok(await on(viewButton('history')), 'Right selects History');
    await key('ArrowRight', 39);
    assert.ok(await on(viewButton('running')), 'Right wraps to Running');
    await load('demo', 'spend/ledger');
    await spendReady();
    await dom(() => q('#spend-tab-ledger').focus());
    await key('ArrowRight', 39);
    await until(() => on('#spend-tab-overview'), 'Right wraps to Overview');
    assert.ok(await visible('#spendOverview'), 'The panel follows its tab');
    for (const [tab, list, draw] of [['ledger', 'ledgerTabs', 'renderLedger'], ['diet', 'dietTabs', 'renderDiet'], ['when', 'whenTabs', 'whenTabs']]) {
      await load('demo', `spend/${tab}`);
      await spendReady();
      const last = await dom((id) => all(`#${id} button`).length - 1, list);
      await dom((id) => q(`#${id} button[aria-selected="true"]`).focus(), list);
      for (const [name, code, index] of [['End', 35, last], ['Home', 36, 0], ['ArrowRight', 39, 1]]) {
        await key(name, code);
        await frames();
        assert.ok(await dom((id, i) => document.activeElement === all(`#${id} button`)[i] &&
          document.activeElement.getAttribute('aria-selected') === 'true', list, index), `${name} selects a day in ${tab}`);
      }
      await evaluate(`${draw}()`);
      await frames();
      assert.ok(await dom((id) => document.activeElement === all(`#${id} button`)[1], list), `${tab} keeps focus on the day when it redraws`);
    }
  });

  await check('Agents list folds from the keyboard and Escape closes the phone sheet', async () => {
    await size(...sizes[0]);
    await load('demo', 'agents');
    await agentsReady('demo');
    await switchView('history');
    const before = await count(agentRows);
    await dom(() => q('#agentList').focus());
    for (let i = 0; i < 12 && !(await evaluate('Boolean(ROOM.items[ROOM.cursor]?.fold)')); i++) await key('ArrowDown', 40);
    assert.ok(await evaluate('Boolean(ROOM.items[ROOM.cursor]?.fold)'), 'A lead with helpers takes the cursor');
    await key('ArrowRight', 39);
    await until(async () => (await count(agentRows)) > before, 'Right shows the helpers');
    await key('ArrowLeft', 37);
    await until(async () => (await count(agentRows)) === before, 'Left folds the helpers');
    await size(...sizes[2]);
    await load('demo', 'agents');
    await agentsReady('demo');
    await openAgent();
    assert.equal(await evaluate('document.activeElement?.id'), 'closeAgent', 'Opening the sheet moves focus into it');
    await key('Escape', 27);
    await until(async () => !(await visible('#closeAgent')), 'Escape closes the sheet');
    assert.equal(await evaluate('document.activeElement?.id'), 'agentList', 'Escape returns focus to the list');
  });

  await check('Reduced motion stops every animation, the cookie included', async () => {
    const moving = () => dom(() => ({
      running: document.getAnimations().filter((animation) => animation.playState === 'running').length,
      cookies: all('#agentListContent .eat-ck .bite').filter((el) => getComputedStyle(el).animationName !== 'none').length,
    }));
    await size(...sizes[0]);
    try {
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
      await load('demo', 'agents');
      await agentsReady('demo');
      const eating = await moving();
      assert.ok(eating.running > 0 && eating.cookies > 0, 'The cookie eats by default');
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await frames();
      assert.deepEqual(await moving(), { running: 0, cookies: 0 });
    } finally {
      await send('Emulation.setEmulatedMedia', { features: [] });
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
    for (const viewport of viewports) {
      const runner = mode === 'real' ? realOnly : check;
      await runner(`${mode} ${viewport.join('x')} measurement`, async () => {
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
        assert.equal(layoutErrors.length, 0, `Layout does not fit: ${layoutErrors.join('; ')}`);
      });
    }
  }
  fixture = undefined;

  // With --viewport, capture just those sizes.
  const wanted = (viewport) => viewports === sizes || viewports.some((chosen) => String(chosen) === String(viewport));

  if (demoRun) {
    const controlQuery = { control: '' };
    const review = '[data-control="approval"]';
    const dialog = '#controlDialog[open]';
    const action = (index) => `#controlActions > button:nth-of-type(${index})`;
    const enabled = (selector) => dom((sel) => q(sel)?.disabled === false, selector);
    const focused = (selector) => dom((sel) => document.activeElement === q(sel), selector);
    const result = (message) => async () => (await text('#controlBody [role="status"]')) === message;
    const openApproval = () => click(review, () => visible(action(3)), 'approval choices appear');
    const closeDialog = () => click(action(1), async () => !(await visible(dialog)), 'result closes');
    const noControlRequests = () => assert.deepEqual(
      liveReads.filter((path) => /^\/api\/control(?:\/|$)/.test(path)), [], 'Demo made no control API requests');

    await check('Plain demo has no control buttons on Now, Agents or Board', async () => {
      await size(...sizes[0]);
      await load('demo');
      for (const route of ['now', 'agents', 'board']) {
        if (route !== 'now') await openRoute(route, () => routeReady(route, 'demo'));
        if (route === 'agents') await openAgent();
        assert.equal(await dom(() => all('[data-control]').length), 0, `No control elements on ${route}`);
      }
      noControlRequests();
    });

    const controlSizes = [sizes[0], [420, 700], sizes[2]];
    await check('Review stays before Open in T3 and fits on approval cards after redraws', async () => {
      await size(...sizes[0]);
      await load('demo', 'now', 'dark', controlQuery);
      await waitVisible(review);
      if (await visible('#attentionMore')) {
        await click('#attentionMore', async () => (await attr('#attentionMore', 'aria-expanded')) === 'true',
          'all request cards are shown');
      }
      await evaluate('document.fonts.ready.then(() => true)');
      for (const viewport of controlSizes) {
        await size(...viewport);
        await frames();
        const problems = await dom((selector, width) => {
          const cards = all('#attentionTickets .attention-card');
          const approvals = cards.filter((card) => card.dataset.kind === 'approval');
          const issues = [];
          if (!approvals.length || approvals.length === cards.length) issues.push('Expected approval and other cards');
          for (let pass = 0; pass < 4; pass++) {
            if (pass) drawNow();
            const root = document.scrollingElement;
            if (root.scrollWidth > root.clientWidth || innerWidth !== width) issues.push('Page scrolls sideways');
            let reviews = 0;
            for (const card of all('#attentionTickets .attention-card')) {
              const buttons = [...card.querySelectorAll(selector)];
              reviews += buttons.length;
              const approval = card.dataset.kind === 'approval';
              const label = card.dataset.attentionId;
              if (buttons.length !== Number(approval)) issues.push(`${label}: ${buttons.length} Review buttons`);
              if (!approval) continue;
              const [button] = buttons;
              const open = card.querySelector('.attention-open');
              if (!button || !open || button.nextElementSibling !== open ||
                  button.textContent.trim() !== 'Review' || open.textContent.trim() !== 'Open in T3') {
                issues.push(`${label}: expected Review followed by Open in T3`);
                continue;
              }
              const bounds = card.getBoundingClientRect();
              for (const item of [button, open]) {
                const box = item.getBoundingClientRect();
                if (!visible(item) || box.left < bounds.left || box.right > bounds.right ||
                    box.top < bounds.top || box.bottom > bounds.bottom) issues.push(`${label}: ${item.textContent} does not fit`);
              }
            }
            if (!reviews || all(selector).length !== reviews) issues.push('Review must appear only on approval cards');
          }
          return [...new Set(issues)];
        }, review, viewport[0]);
        assert.deepEqual(problems, [], `${viewport.join('x')}: ${problems.join('; ')}`);
      }
    });

    await check('Control buttons fit every view on a narrow window', async () => {
      const wide = [];
      for (const viewport of [[420, 700], sizes[2], [360, 700]]) {
        await size(...viewport);
        for (const route of ['now', 'agents', 'board']) {
          await load('demo', route, 'dark', controlQuery);
          await routeReady(route, 'demo');
          // Outside the demo its tag is gone and the Control on button takes the place.
          for (const real of [false, true]) {
            await dom((hide) => { q('#demoTag').hidden = hide; }, real);
            await frames();
            const chip = await visible('[data-control="info"]');
            const { across, width } = await dom(() => ({ across: document.scrollingElement.scrollWidth, width: innerWidth }));
            const what = `${route} at ${viewport[0]}${real ? ' without the demo tag' : ''}`;
            if (across > viewport[0] || width !== viewport[0]) wide.push(`${what}: ${across} across`);
            if (chip !== real) wide.push(`${what}: Control on is ${chip ? 'shown' : 'missing'}`);
          }
        }
      }
      assert.deepEqual(wide, [], wide.join('; '));
    });

    await check('Approval starts on Cancel, restores focus on Escape and allows once', async () => {
      await size(...sizes[0]);
      await load('demo', 'now', 'dark', controlQuery);
      let initial;
      await click(review, async () => {
        initial = await dom(() => {
          const buttons = all('#controlActions button');
          if (buttons.length !== 3) return null;
          return buttons.map((button) => [button.textContent, button.disabled, button === document.activeElement]);
        });
        return initial;
      }, 'approval choices appear');
      assert.ok(await visible(dialog), 'Approval dialog is open');
      assert.deepEqual(initial, [['Allow once', true, false], ['Deny', true, false], ['Cancel', false, true]]);
      await key('Escape', 27);
      await until(async () => !(await visible(dialog)) && await focused(review), 'Escape closes approval and restores focus');
      await openApproval();
      await until(() => enabled(action(1)), 'Allow once becomes enabled');
      await send('Accessibility.enable');
      let problems;
      try {
        problems = await accessibilityProblems();
      } finally {
        await send('Accessibility.disable');
      }
      await dom(() => q('#controlBody .control-text').focus());
      const { stops } = await focusOrder(true);
      const choices = stops.filter((stop) => ['Allow once', 'Deny', 'Cancel'].includes(stop.text));
      await click(action(1), result('Allowed once. T3 has your answer.'), 'approval result');
      await closeDialog();
      assert.deepEqual(problems, [], problems.join('\n'));
      assert.deepEqual(choices.map((stop) => stop.text), ['Allow once', 'Deny', 'Cancel'],
        'Tab reaches the approval choices in order');
      assert.ok(choices.every((stop) => stop.ring === 1 && stop.inView), 'Each approval choice has a visible focus ring');
    });

    for (const theme of ['dark', 'light']) {
      for (const viewport of controlSizes) {
        const name = `${viewport.join('x')}-${theme}`;
        await check(`Approval dialog fits at ${name}`, async () => {
          await size(...viewport);
          await load('demo', 'now', theme, controlQuery);
          await openApproval();
          await evaluate('document.fonts.ready.then(() => true)');
          const problems = await dom((selector, [width, height]) => {
            const modal = q(selector);
            const bounds = modal.getBoundingClientRect();
            const issues = [];
            if (bounds.left < 0 || bounds.top < 0 || bounds.right > width || bounds.bottom > height) {
              issues.push('Dialog extends past the viewport');
            }
            for (const box of [modal, ...modal.querySelectorAll('.control-text')]) {
              if (box.scrollWidth > box.clientWidth) issues.push(`Horizontal overflow in ${box.id || box.className}`);
            }
            const scrollTop = modal.scrollTop;
            try {
              for (const button of modal.querySelectorAll('button')) {
                button.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
                const box = button.getBoundingClientRect();
                const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
                if (!visible(button) || !button.contains(hit) || box.left < bounds.left || box.right > bounds.right ||
                    box.top < bounds.top || box.bottom > bounds.bottom) issues.push(`${button.textContent} is clipped`);
              }
            } finally {
              modal.scrollTop = scrollTop;
            }
            return issues;
          }, dialog, viewport);
          assert.deepEqual(problems, [], problems.join('\n'));
          if (wanted(viewport) && (viewport === sizes[0] || viewport === sizes[2] && theme === 'dark')) {
            await until(() => enabled(action(1)), 'Allow once is ready for the screenshot');
            await captureScreenshot(`control-approval-${name}`, viewport);
          }
        });
      }
    }

    await check('Board task reviews plain text, keeps the draft and starts', async () => {
      const textarea = '#controlBody textarea';
      const draft = 'Check <b>tag</b> \u202E';
      const reviewed = '#controlBody .control-text';
      const reviewTask = () => click(action(1), () => visible(reviewed), 'task review appears');
      await size(...sizes[0]);
      await load('demo', 'board', 'dark', controlQuery);
      await routeReady('board', 'demo');
      await click('[data-control="launch"]', () => visible(textarea), 'New task editor opens');
      assert.equal(await text(action(1)), 'Review');
      assert.ok(await dom((sel) => q(sel).disabled, action(1)), 'An empty task cannot be reviewed');
      await click(textarea, () => focused(textarea), 'task text gets focus');
      await send('Input.insertText', { text: draft });
      await press('Enter');
      assert.equal(await value(textarea), draft + '\n', 'Enter adds a newline and stays in the editor');
      assert.ok(await enabled(action(1)), 'A task with text can be reviewed');
      await reviewTask();
      assert.equal(await dom((sel) => q(sel).textContent, reviewed), 'Check <b>tag</b> [U+202E]\n');
      assert.equal(await dom((sel) => q(sel).childElementCount, reviewed), 0, 'Review displays the tag as text');
      await click(action(2), () => visible(textarea), 'Back returns to the task editor');
      assert.equal(await value(textarea), draft + '\n', 'Back preserves the original draft');
      await reviewTask();
      await until(() => enabled(action(1)), 'Start task becomes enabled');
      assert.equal(await text(action(1)), 'Start task');
      await click(action(1), result('Started. It will show up here in a moment.'), 'task start result');
      await closeDialog();
    });

    for (const viewport of [sizes[0], sizes[2]]) {
      const name = viewport.join('x');
      await check(`Stop a live demo agent at ${name}`, async () => {
        const live = demo.tree;
        assert.equal(live.status, 'live', 'The selected fixture agent is live');
        const route = 'agents?' + new URLSearchParams({ family: demo.root_id, agent: live.id });
        await size(...viewport);
        await load('demo', route, 'dark', controlQuery);
        await click('[data-control="stop"]', () => visible(action(2)), 'Stop choices appear');
        assert.ok(await visible(dialog), 'Stop dialog is open');
        assert.equal(await text('#controlTitle'), 'Stop this agent?');
        await until(() => enabled(action(1)), 'Stop agent becomes enabled');
        assert.equal(await text(action(1)), 'Stop agent');
        if (wanted(viewport)) await captureScreenshot(`control-stop-${name}-dark`, viewport);
        await click(action(1), result('Stopping. T3 has the request.'), 'agent stop result');
        await closeDialog();
      });
    }

    await check('Demo CSP blocks inline script and event handlers', async () => {
      const outcome = await dom(async () => {
        const probe = document.createElement('div');
        probe.hidden = true;
        probe.innerHTML = '<img src=x onerror="document.body.dataset.pwned=1">';
        const script = document.createElement('script');
        script.textContent = 'document.body.dataset.pwned=1';
        const image = probe.querySelector('img');
        let timer;
        const failed = new Promise((resolve) => {
          image.addEventListener('error', () => setTimeout(() => resolve(true), 0), { once: true });
          timer = setTimeout(() => resolve(false), 2000);
        });
        try {
          document.body.append(probe);
          probe.append(script);
          return { imageFailed: await failed, pwned: Object.hasOwn(document.body.dataset, 'pwned') };
        } finally {
          clearTimeout(timer);
          probe.remove();
          delete document.body.dataset.pwned;
        }
      });
      assert.deepEqual(outcome, { imageFailed: true, pwned: false });
      noControlRequests();
    });
  }

  const shots = [
    ['1440x900-dark-now', sizes[0], {}],
    ['1440x900-dark-agents-running', sizes[0], { route: 'agents' }],
    ['1440x900-dark-agents-history', sizes[0], { route: 'agents', view: 'history' }],
    ['1440x900-dark-spend', sizes[0], { route: 'spend' }],
    ['1440x900-dark-prs', sizes[0], { route: 'prs' }],
    ['1440x900-light-prs', sizes[0], { route: 'prs', theme: 'light' }],
    ...[['420x844', [420, 844]], ['390x844', sizes[2]]].flatMap(([name, viewport]) => ['dark', 'light'].map((theme) =>
      [`${name}-${theme}-prs`, viewport, { route: 'prs', theme }])),
    ['1440x900-dark-board', sizes[0], { route: 'board' }],
    ['420x844-dark-now', [420, 844], {}],
    ['1440x900-light-now', sizes[0], { theme: 'light' }],
    ...['light', 'dark'].flatMap((theme) => [['1440x900', sizes[0]], ['420x844', [420, 844]], ['390x844', sizes[2]]].map(([name, viewport]) =>
      [`${name}-${theme}-now-rules`, viewport, { theme, rules: true }])),
    ...['light', 'dark'].flatMap((theme) => [['1440x900', sizes[0]], ['420x844', [420, 844]], ['390x844', sizes[2]]].map(([name, viewport]) =>
      [`${name}-${theme}-diet-advice`, viewport, { route: 'spend/diet', theme }])),
    ['390x844-dark-agents-sheet', sizes[2], { route: 'agents', detail: true }],
    ['390x844-dark-board', sizes[2], { route: 'board' }],
    ['1280x800-light-now', sizes[1], { theme: 'light' }],
    ['1280x800-light-prs', sizes[1], { route: 'prs', theme: 'light' }],
    ['1440x900-light-board', sizes[0], { route: 'board', theme: 'light' }],
    ['1440-dark-sidebar', sizes[0], { crop: '#roomRail' }],
    ['1440-light-sidebar', sizes[0], { crop: '#roomRail', theme: 'light' }],
    ['1000-dark-compact-rail', [1000, 800], { crop: '#roomRail' }],
    ['390-dark-phone-top-bar', sizes[2], { crop: '#roomTop' }],
    // One picture of each folder state, on the demo data.
    ...(demoRun ? [
      ['claude-missing', { claude: 'missing' }], ['claude-not-a-folder', { claude: 'not a folder' }],
      ['codex-missing', { codex: 'missing' }], ['codex-not-a-folder', { codex: 'not a folder' }],
      ['both-missing', { claude: 'missing', codex: 'missing' }],
      ['both-missing-t3-down', { claude: 'missing', codex: 'missing', t3: 'database file not found' }],
    ] : []).flatMap(([state, folders]) => [
      [`1440x900-light-now-${state}`, sizes[0], { theme: 'light', folders }],
      [`1440x900-dark-spend-${state}`, sizes[0], { route: 'spend/overview', folders }],
      [`420x844-dark-now-${state}`, [420, 844], { folders }],
      [`390x844-dark-now-${state}`, sizes[2], { folders }],
      [`390x844-light-spend-${state}`, sizes[2], { route: 'spend/overview', theme: 'light', folders }],
    ]),
  ];
  for (const [name, viewport, options] of shots.filter(([, viewport]) => wanted(viewport))) {
    await check(`screenshot ${name}`, () => screenshot(name, viewport, options));
  }
  let captureTabs = [];
  if (wanted(sizes[0])) {
    await check('Discover Spend tabs for screenshots', async () => {
      await size(...sizes[0]);
      await load(demoRun ? 'demo' : 'real', 'spend');
      await spendReady();
      captureTabs = await spendTabs();
      assert.ok(captureTabs.length >= 2, 'Multiple Spend tabs are available to capture');
    });
  }
  for (const hash of captureTabs) {
    const route = hash.slice(2);
    const name = `1440x900-dark-${route.replace(/[^a-z0-9-]+/gi, '-')}`;
    await check(`screenshot ${name}`, () => screenshot(name, sizes[0], { route }));
  }
  if (demoRun) {
    await check('Demo run never asks the live API for data', () =>
      assert.equal(liveReads.length, 0, `Requested ${[...new Set(liveReads)].join(', ')}`));
  }
}

const usage = `Usage: node tools/check-control-room.mjs [options]
  --demo             only the checks that need the demo fixtures
  --docs             no checks: save the 12 demo pictures the README, guide and site use
  --walk             no checks: print what every view says and measures, for a UX review
  --url URL          running WAMT (env WAMT_CHECK_URL, default ${origin})
  --port PORT        short for --url http://127.0.0.1:PORT
  --browser PATH     Edge, Chrome or Chromium (env WAMT_BROWSER, else detected)
  --viewport WxH     repeatable: sizes for layout measurements and screenshots
  --budget SECONDS   overall limit (env WAMT_CHECK_BUDGET_S, default 300 with --demo, else 900)
  --out DIRECTORY    report.json and PNG screenshots (default: a new temp folder)
Needs Node 22+. A failed or unfinished check exits nonzero.`;

function summaryTable() {
  const rows = report.checks.map(({ name, pass, skipped, ms }) => [
    skipped ? 'SKIP' : pass ? 'PASS' : 'FAIL',
    ms === undefined ? '-' : (ms / 1000).toFixed(1),
    skipped ? `${name} (${skipped})` : name,
  ]);
  return [['RESULT', 'SECONDS', 'CHECK'], ...rows]
    .map(([result, seconds, name]) => `${result.padEnd(6)}  ${seconds.padStart(7)}  ${name}`).join('\n');
}

async function main() {
  const { values } = parseArgs({ options: {
    demo: { type: 'boolean' }, docs: { type: 'boolean' }, walk: { type: 'boolean' }, url: { type: 'string' }, port: { type: 'string' },
    browser: { type: 'string' }, edge: { type: 'string' }, viewport: { type: 'string', multiple: true },
    budget: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log(usage);
    return;
  }
  docsRun = Boolean(values.docs);
  walkRun = Boolean(values.walk);
  demoRun = docsRun || walkRun || Boolean(values.demo);
  report.mode = demoRun ? 'demo' : 'real';
  const base = new URL(values.url ||
    (values.port ? `http://127.0.0.1:${values.port}` : process.env.WAMT_CHECK_URL || origin));
  const appPort = Number(base.port);
  assert.ok(base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname),
    'The base URL must be http on 127.0.0.1 or localhost');
  assert.ok(appPort === 17317 || appPort >= 17400, 'Pass the preview port 17317 or an isolated port from 17400 up');
  origin = base.origin;
  if (values.viewport) {
    viewports = values.viewport.map((size) => {
      const match = /^(\d{3,4})x(\d{3,4})$/.exec(size);
      assert.ok(match, `--viewport takes WIDTHxHEIGHT, got ${size}`);
      return [Number(match[1]), Number(match[2])];
    });
  }
  const budget = Number(values.budget || process.env.WAMT_CHECK_BUDGET_S || (demoRun ? 300 : 900));
  assert.ok(budget > 0, '--budget takes a number of seconds');
  assert.ok(typeof WebSocket === 'function', 'Node 22+ is required for the built-in WebSocket');
  const executable = browserPath(values.browser || values.edge);
  const health = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
  assert.ok(health?.ok, `No WAMT is answering at ${origin}/healthz. Start one first.`);
  const output = values.out ? resolve(values.out) : await mkdtemp(join(tmpdir(), 'wamt-control-room-'));
  await mkdir(output, { recursive: true });
  const profile = await mkdtemp(join(output, 'browser-profile-'));
  const started = performance.now();
  const browser = spawn(executable, [
    '--headless=new', '--enable-unsafe-swiftshader', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check',
    // Without this, Edge on Windows can hand over to a second process and exit.
    ...(/msedge/i.test(executable) ? ['--edge-skip-compat-layer-relaunch'] : []), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let browserLog = '';
  browser.stderr.on('data', (data) => { browserLog = (browserLog + data).slice(-2000); });
  let spawnError;
  browser.on('error', (error) => { spawnError = error; });
  const exited = () => browser.exitCode !== null || browser.signalCode !== null;
  let cdp;
  let session;
  let timer;
  try {
    // A first start on a fresh CI machine can take well over ten seconds.
    const port = await until(async () => {
      if (spawnError) throw spawnError;
      if (exited()) throw new Error(`Browser exited during startup (${browser.exitCode}): ${browserLog.trim()}`);
      try {
        // The port is complete once the line after it has been written.
        const [line, rest] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
        return rest && Number(line);
      } catch (error) {
        // Not there yet, or (on Windows) still locked by the browser writing it.
        if (!['ENOENT', 'EBUSY', 'EPERM'].includes(error.code)) throw error;
        return undefined;
      }
    }, 'browser DevTools port', 90_000).catch((error) => {
      throw new Error(`${error.message}. Browser output: ${browserLog.trim() || 'none'}`);
    });
    assert.ok(port >= 1024 && port <= 65535 && ![7317, 17317, appPort].includes(port), 'Unexpected DevTools port');
    // The browser session reports the real process IDs, which can differ from the spawned one.
    const version = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) });
    assert.ok(version.ok, `Browser version endpoint returned HTTP ${version.status}`);
    session = await Cdp.connect((await version.json()).webSocketDebuggerUrl);
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
    assert.ok(response.ok, `Browser target list returned HTTP ${response.status}`);
    const targets = await response.json();
    const target = targets.find((item) => item.type === 'page');
    assert.ok(target?.webSocketDebuggerUrl, 'Browser did not expose a page target');
    cdp = await Cdp.connect(target.webSocketDebuggerUrl);
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => {
        outOfTime = true;
        reject(new Error(`Time budget of ${budget} s ran out during "${context}"; later checks did not run`));
      }, budget * 1000 - (performance.now() - started));
    });
    await Promise.race([run(cdp, output), limit]);
  } catch (error) {
    report.checks.push({ name: 'harness', pass: false, error: error.message });
    console.error(error);
  } finally {
    clearTimeout(timer);
    try {
      await stopBrowser(browser, session, profile);
    } catch (error) {
      report.checks.push({ name: 'Browser shutdown', pass: false, error: error.message });
    }
    for (const socket of [cdp?.socket, session?.socket]) socket?.close();
    browser.stderr.destroy();
    // Windows can take minutes to release a killed process's handle; Node need not wait.
    browser.unref();
    assert.equal(dirname(profile), output);
    try {
      // Windows can hold the folder for a while after the processes end.
      await until(() => rm(profile, { recursive: true, force: true }).then(() => true, (error) => {
        if (!['EBUSY', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
        return false;
      }), 'the browser profile to be released', 15_000);
    } catch (error) {
      report.warnings.push(`Browser profile ${profile} was not removed: ${error.message}. It is safe to delete.`);
    }
    await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }

  if (!demoRun) console.table(report.metrics.map(({ overflow, ...row }) => row));
  const failed = report.checks.filter((entry) => entry.pass === false);
  const passed = report.checks.filter((entry) => entry.pass).length;
  const skipped = report.checks.filter((entry) => entry.skipped).length;
  console.log(`\n${summaryTable()}\n`);
  for (const warning of report.warnings) console.log(`WARNING ${warning}`);
  for (const { name, error } of failed) {
    console.log(`FAILED ${name}: ${error}`);
    if (process.env.GITHUB_ACTIONS) {
      // An annotation puts the reason on the pull request itself.
      const message = `${name}: ${error}`.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
      console.log(`::error title=UI check::${message}`);
    }
  }
  const seconds = round((performance.now() - started) / 1000);
  console.log(`${passed} passed, ${failed.length} failed, ${skipped} skipped in ${seconds} s. Output: ${output}`);
  process.exitCode = failed.length || !passed ? 1 : 0;
  // A run cut off by the budget still has waits pending.
  if (outOfTime) process.stdout.write('', () => process.exit(1));
}

await main();

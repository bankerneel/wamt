#!/usr/bin/env node
// Node 22+. Run node tools/check-site.mjs [--out DIRECTORY] [--browser PATH].
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, extname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../site/', import.meta.url));
const config = JSON.parse(await readFile(join(root, 'vercel.json'), 'utf8'));
const types = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.jpg': 'image/jpeg',
};

async function serve(request, response) {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = decodeURIComponent(url.pathname);
    const file = resolve(root, path === '/' ? 'index.html' : '.' + path);
    const type = types[extname(file)];
    if (!type || !file.startsWith(resolve(root) + sep)) throw Error('Unknown asset');
    for (const rule of config.headers) {
      if (new RegExp('^' + rule.source + '$').test(path)) {
        for (const {key, value} of rule.headers) response.setHeader(key, value);
      }
    }
    response.setHeader('Content-Type', type);
    response.end(await readFile(file));
  } catch {
    response.writeHead(404).end();
  }
}

// Match check-control-room's browser discovery and CDP transport.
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

const sizes = [[1440, 900], [1024, 768], [420, 844], [390, 844], [320, 700]];
const requiredIds = ['live', 'limits', 'history', 'saving', 'alerts', 'evidence', 'install'];

// These functions run in the inspected page.
async function inspectPage(ids, scripted) {
  const errors = [];
  const all = selector => [...document.querySelectorAll(selector)];
  const visible = el => el?.checkVisibility({visibilityProperty: true, opacityProperty: true});
  await document.fonts.ready;
  for (const font of document.fonts) {
    if (font.status !== 'loaded') errors.push('Missing font ' + font.family);
  }
  await Promise.all(all('img').map(async img => {
    img.loading = 'eager';
    try {
      await img.decode();
      if (!visible(img) || !img.naturalWidth) errors.push('Hidden image ' + img.src);
      if (img.closest('a') && (img.closest('a').href !== img.src || !img.alt ||
          img.naturalWidth !== Number(img.getAttribute('width')) ||
          img.naturalHeight !== Number(img.getAttribute('height')))) errors.push('Check image link, alt or dimensions ' + img.src);
    } catch {
      errors.push('Broken image ' + img.src);
    }
  }));
  if (document.documentElement.scrollWidth > innerWidth) errors.push('Horizontal overflow');
  for (const id of ids) {
    if (!visible(document.getElementById(id))) errors.push('Missing section #' + id);
  }
  for (const a of all('a[href]')) {
    if (a.origin === location.origin && a.hash && !document.getElementById(decodeURIComponent(a.hash.slice(1)))) {
      errors.push('Broken anchor ' + a.hash);
    }
  }
  const headings = all('h1,h2,h3,h4,h5,h6');
  if (all('h1').length !== 1) errors.push('Expected one h1');
  let level = 0;
  for (const h of headings) {
    const next = Number(h.tagName[1]);
    if (!visible(h) || !h.innerText.trim() || next > level + 1) errors.push('Heading ' + h.outerHTML);
    level = next;
  }
  if (scripted !== Boolean(document.querySelector('.command button'))) errors.push('Unexpected script state');
  if (!scripted && !all('nav a').every(visible)) errors.push('Navigation requires JavaScript');
  if (all('.shot img').length < 6 || all('.command code').length < 6) errors.push('Incomplete gallery or commands');
  const content = all('h1,h2,h3,p,dt,dd,a,code,img').map(el => {
    if (!visible(el) && !el.closest('details:not([open])') && !(scripted && el.closest('nav'))) {
      errors.push('Hidden content ' + el.outerHTML.slice(0, 80));
    }
    return [el.textContent, el.getAttribute('href') || el.getAttribute('src')];
  });
  return {errors, content};
}

// Sample a text-free render. Range rectangles follow actual line breaks across
// strips, hills, and command boxes. The inspector rule leaves geometry intact.
async function contrast(png) {
  const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], {type: 'image/png'}));
  const {width, height} = bitmap;
  const ctx = new OffscreenCanvas(width, height).getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const pixels = ctx.getImageData(0, 0, width, height).data;
  const linear = Array.from({length: 256}, (_, i) => {
    const s = i / 255;
    return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4;
  });
  const lum = (r, g, b) => .2126 * linear[r] + .7152 * linear[g] + .0722 * linear[b] + .05;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const errors = [];
  const range = document.createRange();
  let samples = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent.trim()) continue;
    const style = getComputedStyle(node.parentElement);
    const size = parseFloat(style.fontSize);
    const threshold = size >= 24 || (size >= 18.667 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
    const ink = lum(...style.color.match(/\d+/g).map(Number));
    range.selectNodeContents(node);
    let worst = Infinity;
    for (const rect of range.getClientRects()) {
      const left = Math.max(0, Math.ceil(rect.left + scrollX));
      const top = Math.max(0, Math.ceil(rect.top + scrollY));
      for (let y = top; y < Math.min(height, Math.floor(rect.bottom + scrollY)); y++) {
        for (let x = left; x < Math.min(width, Math.floor(rect.right + scrollX)); x++) {
          const i = (y * width + x) * 4;
          const paper = lum(pixels[i], pixels[i+1], pixels[i+2]);
          worst = Math.min(worst, Math.max(ink, paper) / Math.min(ink, paper));
          samples++;
        }
      }
    }
    if (!(worst >= threshold)) errors.push('Contrast ' + worst.toFixed(2) + ' for ' + node.textContent.trim().slice(0, 45));
  }
  if (!samples) errors.push('No pixels sampled');
  return errors;
}

function targets() {
  const errors = [];
  const controls = [...document.querySelectorAll('a,button,summary')].filter(el => el.checkVisibility());
  for (const el of controls) {
    const inline = getComputedStyle(el).display === 'inline' && el.closest('p,.command span');
    if (!inline && el.getBoundingClientRect().height < 24) errors.push('Small target ' + el.outerHTML);
  }
  if (document.documentElement.scrollWidth > innerWidth) errors.push('Horizontal overflow with controls open');
  return {errors, count: controls.length};
}

function focusInfo() {
  const el = document.activeElement;
  const style = getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  const ring = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2 &&
    style.outlineColor !== 'rgba(0, 0, 0, 0)' && el.matches(':focus-visible');
  const visible = rect.bottom > 0 && rect.top < innerHeight && rect.left >= 0 && rect.right <= innerWidth &&
    el.checkVisibility({visibilityProperty: true, opacityProperty: true});
  return {
    index: [...document.querySelectorAll('a,button,summary')].indexOf(el),
    label: el.outerHTML.slice(0, 100), ok: ring && visible,
    menu: el.id === 'menu', summary: el.tagName === 'SUMMARY',
  };
}

async function check(cdp, origin, output) {
  const send = cdp.send.bind(cdp);
  const errors = new Set();
  const record = message => errors.add(message);
  const requests = new Map();
  cdp.events.set('Network.requestWillBeSent', ({requestId, request}) => {
    requests.set(requestId, request.url);
    if (new URL(request.url).origin !== origin) record('Outside request ' + request.url);
  });
  cdp.events.set('Network.responseReceived', ({response}) => {
    if (response.status >= 400) record(response.status + ' ' + response.url);
  });
  cdp.events.set('Network.loadingFailed', e => record(e.errorText + ' ' + requests.get(e.requestId)));
  cdp.events.set('Log.entryAdded', ({entry}) => {
    if (entry.level === 'error' || entry.source === 'security') record(entry.text);
  });
  cdp.events.set('Runtime.exceptionThrown', ({exceptionDetails: e}) => record(e.exception?.description || e.text));
  cdp.events.set('Runtime.consoleAPICalled', ({type, args}) => {
    if (['error', 'assert'].includes(type)) record('Console ' + args.map(a => a.value ?? a.description).join(' '));
  });
  for (const domain of ['Network', 'Log', 'Runtime', 'Page', 'DOM', 'CSS']) await send(domain + '.enable');
  await send('Network.setCacheDisabled', {cacheDisabled: true});
  await send('Emulation.setScrollbarsHidden', {hidden: true});
  const evaluate = async (fn, ...args) => {
    const expression = '(' + fn + ')(...' + JSON.stringify(args) + ')';
    const {result, exceptionDetails} = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  async function load(scripted) {
    await send('Emulation.setScriptExecutionDisabled', {value: !scripted});
    let loaded = false;
    cdp.events.set('Page.loadEventFired', () => { loaded = true; });
    try {
      const nav = await send('Page.navigate', {url: origin + '/?scripts=' + scripted});
      assert.ok(!nav.errorText, nav.errorText);
      await until(() => loaded, 'page load');
    } finally {
      // Re-enable inspector evaluation after the script-free document has loaded.
      await send('Emulation.setScriptExecutionDisabled', {value: false});
    }
    const inspection = await evaluate(inspectPage, requiredIds, scripted);
    inspection.errors.forEach(record);
    return inspection.content;
  }
  async function screenshot(full) {
    const options = {format: 'png', captureBeyondViewport: full};
    if (full) {
      const {width, height} = (await send('Page.getLayoutMetrics')).cssContentSize;
      options.clip = {x: 0, y: 0, width, height, scale: 1};
    }
    return (await send('Page.captureScreenshot', options)).data;
  }
  async function measureContrast() {
    // What a closed section holds counts too, so each is open while this measures.
    const fold = open => evaluate(open => { for (const el of document.querySelectorAll('details')) el.open = open; }, open);
    await fold(true);
    const {frameTree} = await send('Page.getFrameTree');
    const {styleSheetId} = await send('CSS.createStyleSheet', {frameId: frameTree.frame.id});
    const set = text => send('CSS.setStyleSheetText', {styleSheetId, text});
    await set('* { -webkit-text-fill-color: transparent !important; text-decoration-color: transparent !important }');
    try {
      (await evaluate(contrast, await screenshot(true))).forEach(record);
    } finally {
      await set('');
      await fold(false);
    }
  }
  async function press(key, code) {
    const params = {key, code: key, windowsVirtualKeyCode: code};
    const down = key === 'Enter' ? {type: 'keyDown', text: '\r'} : {type: 'rawKeyDown'};
    await send('Input.dispatchKeyEvent', {...params, ...down});
    await send('Input.dispatchKeyEvent', {...params, type: 'keyUp'});
  }
  async function walk() {
    const seen = new Set();
    let state = await evaluate(targets);
    state.errors.forEach(record);
    for (let i = 0; i < state.count; i++) {
      await press('Tab', 9);
      const item = await evaluate(focusInfo);
      if (item.index < 0 || seen.has(item.index)) {
        record('Tab order missed controls near ' + item.label);
        break;
      }
      seen.add(item.index);
      if (!item.ok) record('Missing visible focus ' + item.label);
      if (item.menu || item.summary) {
        await press('Enter', 13);
        const next = await evaluate(targets);
        const expanded = await evaluate(() => {
          const el = document.activeElement;
          if (el.tagName === 'SUMMARY') return el.parentElement.open &&
            [...el.parentElement.querySelectorAll('code')].every(code => code.checkVisibility());
          return el.getAttribute('aria-expanded') === 'true' && document.querySelector('nav').checkVisibility();
        });
        if (!expanded) record('Did not expand ' + item.label);
        next.errors.forEach(record);
        state = next;
      }
    }
    if (seen.size !== state.count) record('Tab reached ' + seen.size + ' of ' + state.count);
  }
  for (const [width, height] of sizes) {
    try {
      await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
      const motion = value => send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value}]});
      await motion('no-preference');
      const plain = await load(false);
      await walk();
      await evaluate(() => { document.activeElement.blur(); scrollTo(0, 0); });
      await measureContrast();
      const enhanced = await load(true);
      if (JSON.stringify(plain) !== JSON.stringify(enhanced)) {
        record('Different content without JavaScript');
      }
      for (const full of [false, true]) {
        const name = 'site-' + width + (full ? '' : '-first') + '.png';
        await writeFile(join(output, name), Buffer.from(await screenshot(full), 'base64'));
      }
      await measureContrast();
      await walk();
      await evaluate(() => { document.activeElement.blur(); scrollTo(0, 0); });
      await measureContrast();
      await motion('reduce');
      const positions = () => [...document.querySelectorAll('.hero svg, .hero svg *')].map(el => {
        const r = el.getBoundingClientRect();
        return [r.x, r.y + scrollY, r.width, r.height];
      });
      const before = await evaluate(positions);
      await evaluate(() => scrollTo(0, 350));
      await delay(250);
      const after = await evaluate(positions);
      const moved = before.some((box, i) => box.some((n, j) => Math.abs(n - after[i][j]) > .1));
      if (moved || await evaluate(() => document.getAnimations().some(a => a.playState === 'running'))) {
        record('Motion with reduced motion enabled');
      }
    } catch (error) {
      record(error.message);
    }
    if (errors.size) {
      process.exitCode = 1;
      for (const error of errors) console.error('FAIL', width + 'x' + height, error);
    } else {
      console.log('PASS', width + 'x' + height, 'load, CSP, images, layout, headings, anchors, Tab, targets, contrast, reduced motion, no JS');
    }
    errors.clear();
  }
}

async function main() {
  const {values} = parseArgs({options: {browser: {type: 'string'}, out: {type: 'string'}}});
  const executable = browserPath(values.browser);
  const output = values.out ? resolve(values.out) : await mkdtemp(join(tmpdir(), 'wamt-site-'));
  await mkdir(output, {recursive: true});
  console.log('Screenshots in', output);
  const server = createServer(serve);
  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', accept);
  });
  try {
    const appPort = server.address().port;
    await runBrowser(executable, output, appPort);
  } finally {
    server.close();
  }
}

async function runBrowser(executable, output, appPort) {
  const profile = await mkdtemp(join(output, 'browser-profile-'));
  const browser = spawn(executable, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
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
    }, 'browser DevTools port', 30_000).catch((error) => {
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
    await check(cdp, 'http://127.0.0.1:' + appPort, output);
  } finally {
    try {
      await stopBrowser(browser, session, profile);
    } finally {
      cdp?.socket.close();
      session?.socket.close();
      browser.stderr.destroy();
      browser.unref();
      assert.equal(dirname(profile), output);
      await rm(profile, {recursive: true, force: true, maxRetries: 10});
    }
  }
}

main().catch(error => {
  console.error('FAIL', error.message);
  process.exitCode = 1;
});

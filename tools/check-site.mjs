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

  async send(method, params = {}, sessionId) {
    assert.equal(this.socket.readyState, WebSocket.OPEN, `Browser disconnected before ${method}`);
    const id = ++this.sequence;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for CDP ${method}`)), 15_000);
        this.pending.set(id, { method, resolve, reject });
        this.socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }
}

const sizes = [[1440, 900], [390, 844], [1024, 768], [420, 844], [320, 700]];
// The story again on other screens. A name saves a sheet of its pictures.
const more = [[1470, 836, 'laptop'], [384, 726, 'galaxy'], [1280, 720, 'short'], [360, 740], [768, 1024]];
// The places in each scene that are pictured and checked.
const moments = {
  hero: [0, .1, .2, .28, .36, .45, .58, .76, .92, 1],
  agents: [0, .35, .5, .8, 1],
  book: [.1, .19, .27, .44, .61, .78, .97],
  lamps: [0, .2, .4, .6, .85, 1],
  night: [.2, .7, 1],
  dawn: [.2, .4, .7, 1],
};
const requiredIds = ['live', 'limits', 'history', 'saving', 'alerts', 'evidence', 'install'];

// These functions run in the inspected page.
async function inspectPage(ids, scripted, day) {
  const errors = [];
  const all = selector => [...document.querySelectorAll(selector)];
  const visible = el => el?.checkVisibility({visibilityProperty: true, opacityProperty: true});
  // Timed text must still have a layout box and remain accessible.
  const present = el => visible(el) || (day && el.matches('.dawn h2,.night p,.sheet h2,.sheet h3,.agents .title *,.page :is(h2,p,a,img)') &&
    el.checkVisibility({visibilityProperty: true}) && !el.closest('[aria-hidden="true"],[inert]'));
  await document.fonts.ready;
  for (const font of document.fonts) {
    if (font.status !== 'loaded') errors.push('Missing font ' + font.family);
  }
  await Promise.all(all('img').map(async img => {
    img.loading = 'eager';
    try {
      await img.decode();
      if (!present(img) || !img.naturalWidth) errors.push('Hidden image ' + img.src);
      if (img.closest('a') && (img.closest('a').href !== img.src || !img.alt ||
          img.naturalWidth !== Number(img.getAttribute('width')) ||
          img.naturalHeight !== Number(img.getAttribute('height')))) errors.push('Check image link, alt or dimensions ' + img.src);
    } catch {
      errors.push('Broken image ' + img.src);
    }
  }));
  if (document.documentElement.scrollWidth > innerWidth) errors.push('Horizontal overflow');
  for (const id of ids) {
    if (!document.getElementById(id)?.checkVisibility()) errors.push('Missing section #' + id);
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
    if (!present(h) || !h.innerText.trim() || next > level + 1) errors.push('Heading ' + h.outerHTML);
    level = next;
  }
  for (const id of ['live', 'limits', 'history', 'evidence', 'saving', 'evening']) {
    const section = document.getElementById(id);
    if (!section?.closest('.book') ||
        section?.querySelector('h2,h3')?.tagName !== 'H2') errors.push('Expected peer heading in #' + id);
  }
  if (scripted !== Boolean(document.querySelector('.command button'))) errors.push('Unexpected script state');
  if (!scripted && !all('nav a').every(visible)) errors.push('Navigation requires JavaScript');
  if (all('.shot img').length < 6 || all('.command code').length < 6) errors.push('Incomplete gallery or commands');
  const content = all('h1,h2,h3,p:not([aria-hidden]),dt,dd,a:not(.shortcut),code,img').map(el => {
    if (!present(el) && !el.closest('details:not([open])') && !(scripted && el.closest('nav'))) {
      errors.push('Hidden content ' + el.outerHTML.slice(0, 80));
    }
    return [el.textContent, el.getAttribute('href') || el.getAttribute('src')];
  });
  return {errors, content};
}

// Sample a text-free render. Range rectangles follow actual line breaks across
// strips, hills, and command boxes. The inspector rule leaves geometry intact.
async function contrast(png, viewport = false, empty = false, offset = 0) {
  let bytes;
  if (Uint8Array.fromBase64) bytes = Uint8Array.fromBase64(png);
  else {
    const data = atob(png);
    bytes = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i);
  }
  const dx = viewport ? 0 : scrollX;
  const dy = viewport ? 0 : scrollY - offset;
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
    if (!node.parentElement.checkVisibility({visibilityProperty: true, opacityProperty: true})) continue;
    // The bites take this heading with the sky behind it.
    if (node.parentElement.closest('[data-bitten]')) continue;
    const style = getComputedStyle(node.parentElement);
    let opacity = 1;
    for (let el = node.parentElement; el; el = el.parentElement) opacity *= Number(getComputedStyle(el).opacity);
    const size = parseFloat(style.fontSize);
    const threshold = size >= 24 || (size >= 18.667 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
    const rgb = style.color.match(/\d+/g).map(Number);
    const ink = lum(...rgb);
    range.selectNodeContents(node);
    // Stars may shine between the strokes of the story's giant words.
    const story = node.parentElement.closest('.blackout, .ask, .caught');
    let worst = Infinity, low = 0, all = 0;
    for (const rect of range.getClientRects()) {
      const left = Math.max(0, Math.ceil((rect.left + dx) * devicePixelRatio));
      const top = Math.max(0, Math.ceil((rect.top + dy) * devicePixelRatio));
      for (let y = top; y < Math.min(height, Math.floor((rect.bottom + dy) * devicePixelRatio)); y++) {
        for (let x = left; x < Math.min(width, Math.floor((rect.right + dx) * devicePixelRatio)); x++) {
          const i = (y * width + x) * 4;
          const paper = lum(pixels[i], pixels[i+1], pixels[i+2]);
          const colour = opacity === 1 ? ink : lum(...rgb.map((v, j) => Math.round(v * opacity + pixels[i+j] * (1 - opacity))));
          const ratio = Math.max(colour, paper) / Math.min(colour, paper);
          worst = Math.min(worst, ratio);
          if (ratio < threshold) low++;
          all++;
          samples++;
        }
      }
    }
    if (story && low < all * .02) continue;
    if (!(worst >= threshold)) errors.push('Contrast ' + worst.toFixed(2) + ' for ' + node.textContent.trim().slice(0, 45));
  }
  if (!samples && !empty) errors.push('No pixels sampled');
  return errors;
}

// CDP gives CSS pixels in clockwise order. Probe either side of each edge
// along its normal. The paper turns blue at night.
async function edges(png, quad, page) {
  const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(png) : Uint8Array.from(atob(png), c => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes]));
  const {width, height} = bitmap;
  const ctx = new OffscreenCanvas(width, height).getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const pixels = ctx.getImageData(0, 0, width, height).data;
  const errors = [];
  for (const [i, edge] of ['top', 'right', 'bottom', 'left'].entries()) {
    const x = quad[2 * i], y = quad[2 * i + 1];
    const dx = quad[(2 * i + 2) % 8] - x, dy = quad[(2 * i + 3) % 8] - y;
    const step = 2 / Math.hypot(dx, dy);
    // Look between the cutouts, especially the rows of figures on page four.
    const points = edge !== 'bottom' ? [.1, .2, .3, .4, .5, .6, .7, .8, .9]
      : page >= 5 ? [.045, .07, .09, .12, .4, .43, .57, .6, .88, .91, .93, .955]
      : page === 3 ? [.06, .08, .18, .34, .35, .65, .66, .82, .92, .94]
      : page === 1 && quad[0] - quad[6] > 5 ? [.08, .28, .36, .38, .62, .64, .69, .71, .92]
      : page === 4 ? [.015, .025, .29, .31, .69, .71, .975, .985]
      : [.01, .02, .04, .17, .83, .94, .96, .98, .99];
    let hits = 0, seen = '';
    for (const t of points) {
      const sample = d => {
        const u = Math.floor((x + dx * t - dy * d) * devicePixelRatio);
        const v = Math.floor((y + dy * t + dx * d) * devicePixelRatio);
        return 4 * (u + v * width);
      };
      const a = sample(step), b = sample(-step);
      const r = pixels[a], g = pixels[a + 1], blue = pixels[a + 2];
      const paper = r > 180 && g > 155 && blue > 135 && r > blue ||
        page === 6 && r > 55 && g > 75 && blue > 130 && blue > r;
      if (paper && Math.hypot(r - pixels[b], g - pixels[b + 1], blue - pixels[b + 2]) > 40) hits++;
      else seen ||= [r, g, blue, 'beside', ...pixels.slice(b, b + 3)].join(' ');
    }
    if (hits <= points.length / 2) errors.push(edge + ' edge ' + hits + '/' + points.length + ', saw ' + seen);
  }
  return errors;
}

function layout(fit = false) {
  const errors = [];
  const visible = el => el.checkVisibility({visibilityProperty: true, opacityProperty: true});
  if (fit) {
    const elements = [...document.querySelectorAll('h1,.lead,.actions a,.forecast time')].filter(visible);
    if (elements.length !== 6) errors.push('Missing hero content');
    for (const el of elements) {
      const r = el.getBoundingClientRect();
      if (!visible(el) || r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) {
        errors.push('Hero does not fit ' + el.outerHTML);
      }
    }
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const boxes = [];
  const shortcut = document.querySelector('.shortcut');
  if (visible(shortcut)) boxes.push({el: shortcut, r: shortcut.getBoundingClientRect(), text: 'Install button'});
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (el === shortcut || !node.textContent.trim() || !visible(el)) continue;
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      if (!r.width || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
      for (const b of boxes) {
        // Lines in a single heading can share font leading.
        if (b.el === el || b.el.contains(el) || el.contains(b.el) || (b.el !== shortcut && el.closest('.blackout'))) continue;
        const tolerance = b.el === shortcut ? 0 : 1;
        if (Math.min(r.right, b.r.right) - Math.max(r.left, b.r.left) > tolerance &&
            Math.min(r.bottom, b.r.bottom) - Math.max(r.top, b.r.top) > tolerance) {
          errors.push('Overlap ' + b.text + ' / ' + node.textContent.trim());
        }
      }
      boxes.push({el, r, text: node.textContent.trim()});
    }
  }
  return errors;
}

// The tallest stretch of an opaque part with nothing in it, so no visitor
// scrolls through an empty screen.
function gaps() {
  const errors = [];
  const boxes = [];
  const shown = '.sheet, footer';
  for (const el of document.querySelectorAll(':is(' + shown + ') :is(h2, h3, p, a, button, img, dt, dd, code, summary, li, .hills), .facts > div')) {
    if (!el.checkVisibility()) continue;
    const r = el.getBoundingClientRect();
    if (r.width && r.height) boxes.push([r.top + scrollY, r.bottom + scrollY]);
  }
  for (const part of document.querySelectorAll(shown)) {
    const r = part.getBoundingClientRect();
    const top = r.top + scrollY, bottom = r.bottom + scrollY;
    let reached = top;
    const inside = boxes.filter(b => b[1] > top && b[0] < bottom).sort((a, b) => a[0] - b[0]);
    for (const [from, to] of [...inside, [bottom, bottom]]) {
      if (from - reached > innerHeight * .4) {
        errors.push('Empty ' + Math.round(from - reached) + ' px in ' + (part.id || part.className || 'footer'));
      }
      reached = Math.max(reached, to);
    }
  }
  return errors;
}

function flat(scripted) {
  const errors = [];
  if (document.documentElement.classList.contains('day') || !document.querySelector('.sky').checkVisibility() ||
      document.querySelector('#day').checkVisibility()) errors.push('Expected SVG fallback');
  for (const stage of document.querySelectorAll('.stage')) {
    if (getComputedStyle(stage.firstElementChild).position === 'sticky' ||
        stage.offsetHeight > stage.firstElementChild.offsetHeight + 1) errors.push('Tall or sticky ' + stage.dataset.scene);
  }
  if (scripted && document.querySelectorAll('.strips i').length !== 25) errors.push('Missing flat strips');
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
    agent: el.closest('.example') && el.getAttribute('aria-label'),
    menu: el.id === 'menu', summary: el.tagName === 'SUMMARY',
  };
}

function evaluator(send) {
  return async (fn, ...args) => {
    const expression = '(' + fn + ')(...' + JSON.stringify(args) + ')';
    const {result, exceptionDetails} = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
}

// Separate windows share the seven second wait and use native animation frames.
// Never run this probe in a document instrumented by stepCanvas.
function countDraws(scene) {
  // The page may still be on its way.
  if (!document.documentElement?.classList.contains('day')) return false;
  if (window.paintStep || document.hidden) throw Error('Expected a visible page with native frames');
  const canvas = document.querySelector('#day');
  const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
  const draw = gl.drawArrays;
  const clear = gl.clear;
  window.calls = 0;
  window.scenes = {};
  let stats;
  gl.clear = function (...args) {
    const name = document.documentElement.dataset.scene;
    stats = window.scenes[name] ??= {frames: 0, calls: 0};
    stats.frames++;
    return clear.apply(this, args);
  };
  gl.drawArrays = function (...args) {
    window.calls++;
    stats.calls++;
    return draw.apply(this, args);
  };
  const stage = document.querySelector('.stage[data-scene="' + scene + '"]');
  scrollTo(0, stage.offsetTop + (stage.offsetHeight - canvas.clientHeight) * .5);
  return true;
}

function scrollStep(part) {
  scrollTo(0, (document.documentElement.scrollHeight - innerHeight) * part);
  return new Promise(resolve => requestAnimationFrame(() => resolve(true)));
}

async function performanceCheck(browser, origin) {
  const pages = [];
  let timer;
  async function probe([width, height], scene) {
    const label = width + 'x' + height + ' ' + scene;
    const {targetId} = await browser.send('Target.createTarget', {url: 'about:blank', newWindow: true});
    pages.push(targetId);
    const {sessionId} = await browser.send('Target.attachToTarget', {targetId, flatten: true});
    const send = (method, params) => browser.send(method, params, sessionId);
    const evaluate = evaluator(send);
    // Match the scene captures on software WebGL.
    await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: .5, mobile: false});
    await send('Page.navigate', {url: origin});
    await until(() => evaluate(countDraws, scene), label + ' load');
    await delay(6500);
    // Pictures that arrive late each draw once more.
    let start;
    await until(async () => {
      start = await evaluate(() => window.calls);
      await delay(800);
      return await evaluate(() => window.calls) === start;
    }, label + ' rest', 15_000).catch(() => {});
    assert.ok(start > 0 && await evaluate(() => !document.hidden && document.documentElement.dataset.scene) === scene, label);
    await delay(500);
    assert.equal(await evaluate(() => window.calls), start, label + ' drew at rest');
    await evaluate(() => scrollBy(0, 10));
    await until(() => evaluate(n => window.calls > n, start), label + ' scroll wake', 1500);
    if (scene === 'hero') return {width, height, send, evaluate};
    await send('Target.closeTarget', {targetId}).catch(() => {});
  }
  // One page at a time, in short calls, since a slow machine needs seconds for a few pictures.
  async function measure({width, height, send, evaluate}) {
    const steps = 16;
    await send('Performance.enable');
    const metrics = async () => Object.fromEntries((await send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
    await evaluate(scrollStep, 0);
    await evaluate(() => { window.scenes = {}; });
    const before = await metrics();
    for (let i = 1; i <= steps; i++) await evaluate(scrollStep, i / steps);
    const after = await metrics();
    const scenes = await evaluate(() => window.scenes);
    const times = ['TaskDuration', 'ScriptDuration', 'LayoutDuration'].map(key =>
      key + ' ' + ((after[key] - before[key]) * 1000 / steps).toFixed(2));
    const calls = Object.entries(scenes).map(([name, s]) => name + ' ' + (s.calls / s.frames).toFixed(1));
    console.log(width + 'x' + height, 'ms/frame', ...times, 'drawArrays/frame', ...calls);
  }
  try {
    const checks = sizes.slice(0, 2).flatMap(size => ['hero', 'book', 'lamps'].map(scene => probe(size, scene)));
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Performance checks exceeded 60 seconds')), 60_000);
    });
    const results = await Promise.race([Promise.allSettled(checks), timeout]);
    for (const result of results) {
      if (result.status === 'rejected') {
        process.exitCode = 1;
        console.error('FAIL', result.reason.message);
      } else if (result.value) await Promise.race([measure(result.value), timeout]);
    }
  } finally {
    clearTimeout(timer);
    await Promise.all(pages.map(targetId => browser.send('Target.closeTarget', {targetId}).catch(() => {})));
  }
}

async function check(cdp, origin, output) {
  const send = cdp.send.bind(cdp);
  const errors = new Set();
  let reason = 'It gave no reason';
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
    if (type === 'warning' && args[0]?.value?.startsWith('The page stays flat')) reason = args[0].value;
    else if (['error', 'assert'].includes(type)) record('Console ' + args.map(a => a.value ?? a.description).join(' '));
  });
  for (const domain of ['Network', 'Log', 'Runtime', 'Page', 'DOM', 'CSS']) await send(domain + '.enable');
  await send('Network.setCacheDisabled', {cacheDisabled: true});
  await send('Emulation.setScrollbarsHidden', {hidden: true});
  const evaluate = evaluator(send);
  const frames = () => evaluate(() => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Timed out waiting for paint')), 3000);
    const next = window.paintStep || requestAnimationFrame;
    next(() => {
      clearTimeout(timer);
      resolve(true);
    });
  }));
  // Only the inspected 3D document runs its canvas loop one paint at a time.
  function stepCanvas() {
    const next = window.requestAnimationFrame.bind(window);
    const pending = new Map();
    let id = 0;
    window.requestAnimationFrame = fn => {
      pending.set(++id, fn);
      return id;
    };
    window.cancelAnimationFrame = key => pending.delete(key);
    window.paintStep = done => next(now => {
      for (const [key, fn] of [...pending]) {
        if (pending.delete(key)) fn(now);
      }
      done();
    });
  }
  async function load(scripted, day = false) {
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
    if (day) {
      await until(() => evaluate(() => document.documentElement.classList.contains('day')),
        'the 3D page', 8000).catch(error => { throw Error(error.message + '. ' + reason); });
    }
    await frames();
    const inspection = await evaluate(inspectPage, requiredIds, scripted, day);
    if (!day) (await evaluate(flat, scripted)).forEach(record);
    inspection.errors.forEach(record);
    return inspection.content;
  }
  async function screenshot(full, clip) {
    const options = {format: 'png', captureBeyondViewport: full, optimizeForSpeed: true};
    if (clip) options.clip = clip;
    else if (full) {
      const {width, height} = (await send('Page.getLayoutMetrics')).cssContentSize;
      options.clip = {x: 0, y: 0, width, height, scale: 1};
    }
    return (await send('Page.captureScreenshot', options)).data;
  }
  async function inspector() {
    const {frameTree} = await send('Page.getFrameTree');
    const {styleSheetId} = await send('CSS.createStyleSheet', {frameId: frameTree.frame.id});
    return text => send('CSS.setStyleSheetText', {styleSheetId, text});
  }
  const erase = '* { -webkit-text-fill-color: transparent !important; text-decoration-color: transparent !important }';
  async function measureContrast(sheets = false) {
    // What a closed section holds counts too, so each is open while this measures.
    const fold = open => evaluate(open => { for (const el of document.querySelectorAll('details')) el.open = open; }, open);
    await fold(true);
    const set = await inspector();
    await set(erase + ' .shot img { visibility: hidden } .rise { animation: none !important }');
    try {
      // A full document capture cannot show each sticky scene at its own scroll position.
      if (sheets) {
        const clips = await evaluate(() => [...document.querySelectorAll('.sheet,footer')].map(el => ({
          x: 0, y: el.offsetTop, width: innerWidth, height: el.offsetHeight, scale: 1,
        })));
        for (const clip of clips) {
          (await evaluate(contrast, await screenshot(true, clip), false, false, clip.y)).forEach(record);
        }
      } else {
        (await evaluate(contrast, await screenshot(true))).forEach(record);
      }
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
  async function walk(scripted) {
    const agents = new Set();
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
      if (item.agent) {
        agents.add(item.agent);
        if (item.agent === 'Add an agent') {
          const count = () => evaluate(() => Number(document.querySelector('.example span').textContent));
          const before = await count();
          await press('Enter', 13);
          if (await count() !== before + 1) record('Keyboard agent change');
        }
      }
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
    if (scripted && agents.size !== 2) record('Keyboard missed agent buttons');
    if (seen.size !== state.count) record('Tab reached ' + seen.size + ' of ' + state.count);
  }
  let scale = 1;
  const resize = (width, height) => send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: scale, mobile: false});
  const motion = value => send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value}]});
  const top = async () => {
    await evaluate(() => { document.activeElement.blur(); scrollTo(0, 0); });
    await frames();
  };
  async function fits(width, height) {
    const extra = width === 1440 ? [[1024, 600], [1440, 780], [1920, 900], [2560, 1300]]
      : width === 390 ? [[360, 640]] : [];
    for (const [w, h] of [...extra, [width, height]]) {
      await resize(w, h);
      await frames();
      for (const error of await evaluate(layout, true)) record(w + 'x' + h + ' ' + error);
    }
  }
  async function anchors() {
    await top();
    const menu = await evaluate(() => {
      const button = document.querySelector('#menu');
      if (button.checkVisibility() && button.getAttribute('aria-expanded') !== 'true') {
        button.focus();
        return true;
      }
      return false;
    });
    if (menu) await press('Enter', 13);
    await evaluate(() => document.querySelector('nav a').focus());
    await press('Enter', 13);
    for (const id of requiredIds) {
      if (id !== 'live') await evaluate(id => { location.hash = id; }, id);
      await frames();
      const landed = await evaluate(id => {
        const el = document.getElementById(id);
        const heading = el.querySelector('h2,h3');
        const rect = heading.getBoundingClientRect();
        const closed = document.documentElement.classList.contains('day') && el.matches('.page:not(.open)');
        return !closed && location.hash === '#' + id && rect.top >= -1 && rect.bottom <= innerHeight;
      }, id);
      if (!landed) record('Missed anchor #' + id);
    }
    await evaluate(() => history.replaceState(null, '', location.pathname + location.search));
    await top();
  }
  async function control() {
    const outputs = await evaluate(() => {
      const [minus, plus] = document.querySelectorAll('.example button');
      const read = () => document.querySelector('output').textContent;
      for (let i = 0; i < 6; i++) minus.click();
      const result = [minus.disabled, read()];
      for (let i = 0; i < 6; i++) {
        plus.click();
        result.push(read());
      }
      return [...result, plus.disabled];
    });
    assert.deepEqual(outputs, [true, 'No agents. Light until 19:20.', '1 agent. Light until 19:20.',
      '2 agents. Dark at 17:54, 1 h 26 min early.', '3 agents. Dark at 16:43, 2 h 37 min early.',
      '4 agents. Dark at 16:07, 3 h 13 min early.', '5 agents. Dark at 15:46, 3 h 34 min early.',
      '6 agents. Dark at 15:31, 3 h 49 min early.', true]);
  }
  // All moments of all scenes on one picture, small enough to look over in one go.
  async function review(shots, name, columns, width) {
    const data = await evaluate(async (shots, columns, width) => {
      const pictures = await Promise.all(shots.map(async shot =>
        createImageBitmap(new Blob([Uint8Array.fromBase64 ? Uint8Array.fromBase64(shot) : Uint8Array.from(atob(shot), c => c.charCodeAt(0))]))));
      const wide = pictures[0].width > pictures[0].height;
      columns ??= wide ? 5 : 12;
      width ??= wide ? 560 : 195;
      const height = Math.round(width * pictures[0].height / pictures[0].width);
      const sheet = new OffscreenCanvas(columns * (width + 6), Math.ceil(pictures.length / columns) * (height + 6));
      const ctx = sheet.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, sheet.width, sheet.height);
      pictures.forEach((picture, i) =>
        ctx.drawImage(picture, i % columns * (width + 6), Math.floor(i / columns) * (height + 6), width, height));
      const bytes = new Uint8Array(await (await sheet.convertToBlob({type: 'image/webp', quality: .8})).arrayBuffer());
      let text = '';
      for (const byte of bytes) text += String.fromCharCode(byte);
      return btoa(text);
    }, shots, columns, width);
    await writeFile(join(output, name), Buffer.from(data, 'base64'));
  }
  // The whole scroll in small steps, for what only shows between two scenes.
  async function steps(width, height, name) {
    const shots = [];
    const end = await evaluate(() => document.documentElement.scrollHeight - innerHeight);
    for (let y = 0; y < end; y += height * .35) {
      await evaluate(y => scrollTo(0, y), y);
      await frames();
      await frames();
      (await evaluate(layout)).forEach(error => record('At ' + (y / height).toFixed(2) + ' screens ' + error));
      shots.push(await screenshot(false));
    }
    await review(shots, name, width > height ? 9 : 16, width > height ? 300 : 150);
    await top();
  }
  // Come back up far enough to reveal Install wherever it belongs.
  async function arrive(scene, p) {
    const y = await evaluate((scene, p) => {
      const el = document.querySelector('.stage[data-scene="' + scene + '"]');
      const y = el.offsetTop + p * (el.offsetHeight - el.firstElementChild.offsetHeight);
      scrollTo(0, y + 90);
      return y;
    }, scene, p);
    await frames();
    await evaluate(y => scrollTo(0, y), y);
    await frames();
    await frames();
    if (scene === 'agents' || scene === 'book') {
      await delay(600);
      await frames();
    }
  }
  const move = (x, y) => send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
  async function picture(page, width, png, report, hover) {
    const {root} = await send('DOM.getDocument');
    const {nodeId} = await send('DOM.querySelector', {nodeId: root.nodeId, selector: '.page.open .shot'});
    if (!nodeId) return report('Missing open link on page ' + page);
    const {model: {border}} = await send('DOM.getBoxModel', {nodeId});
    let wrong = await evaluate(edges, png, border, page);
    // A slow machine can show the canvas a little after the page around it.
    for (let i = 0; wrong.length && i < 5; i++) {
      await delay(200);
      await frames();
      wrong = await evaluate(edges, await screenshot(false), border, page);
    }
    for (const error of wrong) report('Page ' + page + ' ' + error);
    if (!hover) return;
    await move((border[0] + border[4]) / 2, (border[1] + border[5]) / 2);
    await frames();
    if (!await evaluate(() => {
      const link = document.querySelector('.page.open .shot');
      const style = getComputedStyle(link);
      return link.matches(':hover') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2 &&
        style.outlineColor !== 'rgba(0, 0, 0, 0)' && link.checkVisibility({opacityProperty: true, visibilityProperty: true});
    })) report('Missing hover outline on page ' + page);
    const shot = await screenshot(false);
    await writeFile(join(output, 'hover-' + page + '-' + width + '.png'), Buffer.from(shot, 'base64'));
    await move(0, 0);
    await frames();
    return shot;
  }
  async function scenes(width, height, full, sheet) {
    const shots = [];
    const set = await inspector();
    for (const [scene, stops] of Object.entries(full ? moments : {hero: [0], book: moments.book})) {
      for (const p of stops) {
        const name = 'stage-' + scene + '-' + p + '-' + width;
        if (scene === 'book' && p === stops[0]) await move(0, 0);
        await arrive(scene, p);
        const report = error => record(name + ' ' + error);
        (await evaluate(layout)).forEach(report);
        const state = await evaluate(() => {
          const visible = selector => document.querySelector(selector).checkVisibility({visibilityProperty: true, opacityProperty: true});
          return {
            day: document.documentElement.classList.contains('day'),
            count: document.querySelector('.example span').textContent,
            lit: document.querySelectorAll('dl .lit').length,
            shortcut: visible('.shortcut'),
            dawn: visible('.dawn h2'),
            night: visible('.night p'),
            words: ['.blackout', '.ask', '.caught', '.caption'].findIndex(visible),
            page: [...document.querySelectorAll('.page')].findIndex(el => el.checkVisibility({opacityProperty: true})),
          };
        });
        if (!state.day) throw Error('WebGL unavailable during ' + name);
        if (state.shortcut !== (scene !== 'hero' && scene !== 'dawn')) report('Install shortcut visibility');
        if (scene === 'agents' && Number(state.count) !== Math.min(4, 1 + Math.floor(p * 4))) report('Automatic agent count');
        if (scene === 'lamps' && state.lit !== [.16, .26, .36, .46, .56].filter(at => p >= at).length) report('Lamp timing');
        if (scene === 'night' && state.night !== (p >= .55)) report('Night timing');
        if (scene === 'dawn' && state.dawn !== (p > .55)) report('Dawn timing');
        if (scene === 'hero' && state.words !== [.45, .58, .76, .92].indexOf(p)) report('Words of the story');
        if (scene === 'book' && state.page !== [.1, .27, .44, .61, .78, .97].indexOf(p)) report('Page of the book');
        const png = await screenshot(false);
        await writeFile(join(output, name + '.png'), Buffer.from(png, 'base64'));
        if (full) shots.push(png);
        if (scene === 'book' && state.page >= 0) await picture(state.page + 1, width, png, report, true);
        const empty = scene === 'dawn' && p <= .55 || scene === 'night' && p < .55 || scene === 'lamps' && p > .73 ||
          scene === 'hero' && [.1, .2, .28, .36, 1].includes(p) || scene === 'book' && state.page < 0;
        // Only visible type needs a second, text-free background sample.
        const eraseText = !empty || state.shortcut || width >= 896;
        if (eraseText) await set(erase);
        try {
          (await evaluate(contrast, eraseText ? await screenshot(false) : png, true, empty)).forEach(report);
        } finally {
          if (eraseText) await set('');
        }
      }
    }
    // Entering, just before the first turn, after the leaf clears, and leaving.
    for (const [p, page] of [[-.01, 1], [.169, 1], [.21, 2], [1.02, 6]]) {
      await arrive('book', p);
      const report = error => record('Book ' + p + ' ' + error);
      (await evaluate(layout)).forEach(report);
      if (!await evaluate(page => document.querySelectorAll('.page')[page - 1].matches('.open'), page)) {
        report('Expected page ' + page);
      } else await picture(page, width, await screenshot(false), report, false);
    }
    const end = await evaluate(() => document.documentElement.scrollHeight - innerHeight);
    for (let y = end; y > 0; y -= height * .35) {
      await evaluate(y => scrollTo(0, y), y);
      await frames();
      await frames();
      (await evaluate(layout)).forEach(error => record('Up at ' + (y / height).toFixed(2) + ' screens ' + error));
    }
    if (full) {
      for (const tall of [height, height * 1.35]) {
        await resize(width, Math.round(tall));
        await frames();
        (await evaluate(gaps)).forEach(error => record(Math.round(tall) + ' ' + error));
      }
      await resize(width, height);
      // A resize first puts the page back where it was.
      await frames();
      await evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      await frames();
      const last = await evaluate(() => document.querySelector('.clock span').textContent);
      if (!/^[78]:/.test(last)) record('The page ends in the morning, but the clock says ' + last);
    }
    if (sheet) await review(shots, 'review-' + sheet + '.webp');
    await top();
  }
  function done(width, height, passed) {
    const size = width + 'x' + height;
    if (errors.size) {
      process.exitCode = 1;
      for (const error of errors) console.error('FAIL', size, error);
    } else console.log('PASS', size, passed);
    errors.clear();
  }
  for (const [width, height] of sizes) {
    try {
      scale = 1;
      await resize(width, height);
      const plain = await load(false);
      await motion('no-preference');
      await fits(width, height);
      await walk(false);
      await anchors();
      await measureContrast();
      const compare = content => {
        if (JSON.stringify(plain) !== JSON.stringify(content)) record('Different content without JavaScript');
      };
      const {identifier} = await send('Page.addScriptToEvaluateOnNewDocument', {source: `
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...args) {
          return /webgl/i.test(type) ? null : get.call(this, type, ...args);
        };`});
      try {
        compare(await load(true));
        await evaluate(async () => {
          await import('/day.js').catch(() => { throw Error('WebGL unavailable, day.js failed to load'); });
          await document.fonts.ready;
        });
        await frames();
        (await evaluate(flat, true)).forEach(record);
      } finally {
        await send('Page.removeScriptToEvaluateOnNewDocument', {identifier});
      }
      for (const full of [false, true]) {
        const name = 'site-' + width + (full ? '' : '-first') + '.png';
        await writeFile(join(output, name), Buffer.from(await screenshot(full), 'base64'));
      }
      await fits(width, height);
      await measureContrast();
      await walk(true);
      await top();
      await measureContrast();
      await control();
      await anchors();
      const full = width === 1440 || width === 390;
      scale = .5;
      await resize(width, height);
      const step = await send('Page.addScriptToEvaluateOnNewDocument', {source: '(' + stepCanvas + ')()'});
      try {
        compare(await load(true, true));
      } finally {
        await send('Page.removeScriptToEvaluateOnNewDocument', step);
      }
      await fits(width, height);
      await scenes(width, height, full, full && (width > 600 ? 'wide' : 'phone'));
      if (full) {
        await measureContrast(true);
        await walk(true);
        await control();
      }
      await anchors();
      await motion('reduce');
      // The page hears of the change with its next picture, which can be late here.
      let left;
      await until(async () => !(left = await evaluate(flat, true)).length, 'the flat page', 3000).catch(() => left.forEach(record));
      scale = 1;
      await resize(width, height);
      compare(await load(true));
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
    done(width, height, 'load, CSP, images, layout, headings, anchors, Tab, targets, contrast, reduced motion, no JS');
  }
  scale = .5;
  await motion('no-preference');
  await send('Page.addScriptToEvaluateOnNewDocument', {source: '(' + stepCanvas + ')()'});
  for (const [width, height, sheet] of more) {
    try {
      await resize(width, height);
      await load(true, true);
      await scenes(width, height, true, sheet);
      if (sheet === 'laptop') {
        // The hovered pictures once more at full size, to look at closely.
        scale = 1;
        await resize(width, height);
        const shots = [];
        for (const [i, p] of [.1, .44, .97].entries()) {
          await arrive('book', p);
          shots.push(await picture([1, 3, 6][i], width, await screenshot(false), record, true));
        }
        await review(shots.filter(Boolean), 'review-hover.webp', 1, width);
        scale = .5;
        await resize(width, height);
        await top();
      }
      if (sheet && sheet !== 'laptop') await steps(width, height, 'review-steps-' + sheet + '.webp');
    } catch (error) {
      record(error.message);
    }
    done(width, height, 'every scene, layout, contrast');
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
    // Headless Chrome on a machine without a graphics card draws WebGL in software only with this.
    '--enable-unsafe-swiftshader',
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
    const origin = 'http://127.0.0.1:' + appPort;
    await check(cdp, origin, output);
    await performanceCheck(session, origin);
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

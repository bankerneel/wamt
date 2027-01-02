#!/usr/bin/env node
// Opens the landing page and the dashboard's demo in Safari on a Mac, and in
// Safari on an iPhone simulator, through Apple's own safaridriver. Nothing is
// installed. It checks that the 3D pictures start, measures how evenly they
// move, and puts what it saw on contact sheets.
//
//   sudo safaridriver --enable        once per Mac
//   node tools/check-safari.mjs --out /tmp/safari [--no-phone]
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain',
};
const MOMENTS = {
  hero: [0, 0.2, 0.45, 0.6, 0.76, 1], agents: [0.5, 1], book: [0.1, 0.27, 0.44, 0.97], lamps: [0.4, 0.9], night: [1], dawn: [0.4, 1],
};
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

const { values } = parseArgs({ options: { out: { type: 'string' }, 'no-phone': { type: 'boolean' } } });
const out = resolve(values.out ?? 'safari-report');
await mkdir(out, { recursive: true });
const failures = [], notes = [];
const fail = (text) => { failures.push(text); console.error('FAIL', text); };
const note = (text) => { notes.push(text); console.log(text); };

// Two small servers with the headers of the real ones: site/ as Vercel sends
// it, and the dashboard as src/http.rs does, with its script allowed by nonce.
const siteHeaders = Object.fromEntries(JSON.parse(await readFile(join(ROOT, 'site/vercel.json'), 'utf8'))
  .headers[0].headers.map(({ key, value }) => [key, value]));
siteHeaders['Cache-Control'] = 'no-store';
const rust = await readFile(join(ROOT, 'src/http.rs'), 'utf8');
const dashboardPolicy = /const CSP: &str = "([^"]+)"/.exec(rust)[1];
async function send(response, base, path, headers = {}) {
  const file = normalize(join(base, path));
  if (!file.startsWith(base) || !existsSync(file)) return response.writeHead(404).end();
  response.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', ...headers }).end(await readFile(file));
}
const listen = (handler) => new Promise((done) => {
  const server = createServer((request, response) => {
    handler(new URL(request.url, 'http://x').pathname, response).catch(() => response.writeHead(500).end());
  }).listen(0, '127.0.0.1', () => done(server));
});
// GitHub's Macs ask for less motion, and get the flat page as they should. The
// page is then served again without that question, to see the 3D one too.
let still = false;
const site = await listen(async (path, response) => {
  if (path === '/main.js') {
    // The page says in the console why it stays flat, so keep what it says.
    let script = `window.said = [${still}];
      console.warn = (...words) => window.said.push(words.join(' '));
      addEventListener('error', (event) => window.said.push(event.message));
      addEventListener('unhandledrejection', (event) => window.said.push(String(event.reason)));
      ` + await readFile(join(ROOT, 'site/main.js'), 'utf8');
    script = script.replace("flat: ' + error.message", "flat: ' + error.message + ' ' + error.stack");
    if (still) script = script.replace('(prefers-reduced-motion: reduce)', 'not all');
    return response.writeHead(200, { 'Content-Type': TYPES['.js'], ...siteHeaders }).end(script);
  }
  return send(response, join(ROOT, 'site'), path === '/' ? 'index.html' : decodeURIComponent(path), siteHeaders);
});
const dashboard = await listen(async (path, response) => {
  if (path.startsWith('/assets/')) return send(response, join(ROOT, 'ui/assets'), path.slice(8));
  if (path !== '/') return response.writeHead(404).end();
  const nonce = randomBytes(16).toString('hex');
  let page = (await readFile(join(ROOT, 'ui/index.html'), 'utf8')).replace('<script>', `<script nonce="${nonce}">`);
  if (still) page = page.replaceAll('matchMedia("(prefers-reduced-motion: reduce)")', 'matchMedia("not all")');
  response.writeHead(200, { 'Content-Type': TYPES['.html'], 'Content-Security-Policy': `${dashboardPolicy}; script-src 'nonce-${nonce}'` }).end(page);
});
const urls = { site: `http://127.0.0.1:${site.address().port}/`, dashboard: `http://127.0.0.1:${dashboard.address().port}/?demo` };

const port = 4700 + Math.floor(Math.random() * 200);
const driver = spawn('safaridriver', ['-p', String(port)], { stdio: 'inherit' });
async function call(method, path, body, patience = 240_000) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, body: body && JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(patience),
  });
  const { value } = await response.json();
  if (value?.error) throw new Error(`${value.error}: ${value.message}`);
  return value;
}

class Session {
  static async open(capabilities) {
    let last;
    for (let i = 0; i < 4; i++) {
      try {
        const { sessionId, capabilities: got } = await call('POST', '/session', { capabilities: { alwaysMatch: capabilities } });
        const session = new Session();
        session.base = `/session/${sessionId}`;
        session.got = got;
        await call('POST', `${session.base}/timeouts`, { script: 60_000, pageLoad: 60_000 });
        return session;
      } catch (error) { last = error; await delay(4000); }
    }
    throw last;
  }
  go(url) { return call('POST', `${this.base}/url`, { url }); }
  run(fn, ...args) { return call('POST', `${this.base}/execute/sync`, { script: `return (${fn})(...arguments)`, args }); }
  wait(fn, ...args) {
    return call('POST', `${this.base}/execute/async`, {
      script: `const done = arguments[arguments.length - 1]; (${fn})(...[...arguments].slice(0, -1)).then(done, (error) => done({ failed: String(error) }))`, args,
    });
  }
  async until(fn, what, timeout = 15_000) {
    const end = Date.now() + timeout;
    do { if (await this.run(fn)) return true; await delay(150); } while (Date.now() < end);
    fail(`${what} did not happen in ${timeout / 1000} s`);
    return false;
  }
  picture() { return call('GET', `${this.base}/screenshot`); }
  close() { return call('DELETE', this.base).catch(() => {}); }
}

// One sheet for many pictures. Safari writes JPEG, not WebP.
async function sheet(session, shots, columns, width, name) {
  await session.go('about:blank');
  // In parts, since one message with every picture is too long for the driver.
  await session.run(() => { window.shots = []; });
  for (const shot of shots) await session.run((data) => { window.shots.push(data); }, shot);
  const data = await session.wait(async (columns, width) => {
    const pictures = await Promise.all(window.shots.map(async (data) => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + data;
      await image.decode();
      return image;
    }));
    const height = Math.round(width * pictures[0].height / pictures[0].width);
    const canvas = document.createElement('canvas');
    canvas.width = columns * (width + 6);
    canvas.height = Math.ceil(pictures.length / columns) * (height + 6);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    pictures.forEach((picture, i) => ctx.drawImage(picture, i % columns * (width + 6), Math.floor(i / columns) * (height + 6), width, height));
    return canvas.toDataURL('image/jpeg', 0.72).split(',')[1];
  }, columns, width);
  if (data.failed) return fail(`${name}: ${data.failed}`);
  await writeFile(join(out, name), Buffer.from(data, 'base64'));
}

// How evenly a page moves: the time between pictures while it scrolls.
const pace = (session) => session.wait(async () => {
  const gaps = [];
  const start = scrollY, length = Math.min(document.documentElement.scrollHeight - innerHeight, innerHeight * 9);
  await new Promise((done) => {
    let first, last;
    requestAnimationFrame(function step(now) {
      first ??= now;
      if (last) gaps.push(now - last);
      last = now;
      const t = Math.min(1, (now - first) / 5000);
      scrollTo(0, start + length * t);
      if (t < 1) requestAnimationFrame(step); else done();
    });
  });
  gaps.sort((a, b) => a - b);
  const at = (share) => Math.round(gaps[Math.floor((gaps.length - 1) * share)] * 10) / 10;
  return { frames: gaps.length, median: at(0.5), p95: at(0.95), worst: at(1) };
});

async function landing(session, where, screen) {
  if (!existsSync(join(ROOT, 'site/day.js'))) return [];
  await session.go(urls.site);
  still = await session.run(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (still) {
    await delay(1500);
    if (await session.run(() => document.documentElement.classList.contains('day'))) fail(`${where}: moves although less motion is asked for`);
    note(`${where} asks for less motion: the flat page showed, and the 3D one is checked next`);
    await session.go('about:blank');
    await session.go(urls.site);
  }
  const drew = await session.until(() => document.documentElement.classList.contains('day'), `${where}: the 3D landing page`);
  note(`${where}: ${JSON.stringify(await session.run(() => {
    const gl = document.createElement('canvas').getContext('webgl');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    return { agent: navigator.userAgent, view: [innerWidth, innerHeight, devicePixelRatio], gl: gl && gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) };
  }))}`);
  if (!drew) {
    note(`${where}: ${JSON.stringify(await session.run(() => ({
      said: window.said, ready: document.readyState, hidden: document.hidden, short: matchMedia('(max-height: 37rem), (max-width: 19.99rem)').matches,
      loaded: performance.getEntriesByType('resource').map((file) => `${file.name.split('/').at(-1)} ${Math.round(file.startTime)}+${Math.round(file.duration)}`),
    })))}`);
    return [await session.picture()];
  }
  await delay(1500);
  const said = await session.run(() => window.said.slice(1));
  if (said.length) note(`${where} says: ${said.join('; ')}`);
  const shots = [];
  for (const [stage, stops] of Object.entries(MOMENTS)) {
    for (const p of stops) {
      const y = await session.run((stage, p) => {
        const el = document.querySelector(`.stage[data-scene="${stage}"]`);
        const y = el.offsetTop + p * (el.offsetHeight - el.firstElementChild.offsetHeight);
        scrollTo(0, y + 90);
        return y;
      }, stage, p);
      await delay(100);
      await session.run(y => scrollTo(0, y), y);
      await delay(stage === 'agents' || stage === 'book' ? 900 : 350);
      const wide = await session.run(() => document.documentElement.scrollWidth - innerWidth);
      if (wide > 0) fail(`${where}: ${stage} ${p} is ${wide} px wider than the window`);
      shots.push(await (screen ? screen() : session.picture()));
    }
  }
  await session.run(() => scrollTo(0, 0));
  await delay(400);
  note(`${where}: landing page while scrolling, ms between pictures: ${JSON.stringify(await pace(session))}`);
  if (!await session.run(() => document.documentElement.classList.contains('day'))) fail(`${where}: the 3D page gave up while scrolling`);
  return shots;
}

async function control(session, where, screen) {
  const shots = [];
  await session.go(urls.dashboard);
  still = await session.run(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  // The simulator needs ten seconds for a picture, so it shows two pages.
  for (const route of screen ? ['now', 'spend'] : ['now', 'agents', 'spend', 'prs', 'board']) {
    await session.go('about:blank');
    await session.go(`${urls.dashboard}#/${route}`);
    const has3d = await session.run(() => typeof paperSky === 'function');
    if (has3d) await session.until(() => document.querySelector('#sky canvas') && !document.querySelector('#sky canvas').hidden
      && document.querySelector('#skyPicture').dataset.paper === 'settled', `${where}: the paper sky on ${route}`);
    else await session.until(() => document.querySelector('#skyTitle')?.textContent.includes('minutes'), `${where}: the sky on ${route}`);
    await delay(400);
    const wide = await session.run(() => document.documentElement.scrollWidth - innerWidth);
    if (wide > 0) fail(`${where}: ${route} is ${wide} px wider than the window`);
    shots.push(await (screen ? screen() : session.picture()));
  }
  return shots;
}

try {
  await delay(1500);
  const mac = await Session.open({ browserName: 'safari' });
  note(`Safari ${mac.got.browserVersion}`);
  await call('POST', `${mac.base}/window/rect`, { x: 0, y: 0, width: 1440, height: 900 });
  const wide = await landing(mac, 'Mac');
  const pages = await control(mac, 'Mac');
  if (wide.length) await sheet(mac, wide, 6, 440, 'review-safari.jpg');
  await sheet(mac, pages, 2, 900, 'review-safari-dash.jpg');
  await mac.close();

  if (!values['no-phone']) {
    // The newest iPhone this Mac can simulate. Its whole screen is the
    // picture, so Safari's own bars are in it.
    const { devices } = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', 'available', '--json'], { encoding: 'utf8' }));
    const [runtime, list] = Object.entries(devices).filter(([key, all]) => /iOS/.test(key) && all.some((d) => /^iPhone/.test(d.name)))
      .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
    const device = list.filter((d) => /^iPhone \d+$/.test(d.name)).at(-1) ?? list.find((d) => /^iPhone/.test(d.name));
    note(`Simulator: ${device.name}, ${runtime.split('.').at(-1)}`);
    if (device.state !== 'Booted') execFileSync('xcrun', ['simctl', 'boot', device.udid]);
    execFileSync('xcrun', ['simctl', 'bootstatus', device.udid, '-b'], { stdio: 'ignore', timeout: 300_000 });
    const phone = await Session.open({ browserName: 'safari', platformName: 'iOS', 'safari:useSimulator': true, 'safari:deviceUDID': device.udid });
    const screen = async () => {
      const file = join(out, 'screen.png');
      execFileSync('xcrun', ['simctl', 'io', device.udid, 'screenshot', file], { stdio: 'ignore' });
      // A quarter of the pixels is plenty for a sheet.
      execFileSync('sips', ['--resampleWidth', '430', file], { stdio: 'ignore' });
      return (await readFile(file)).toString('base64');
    };
    const swipe = () => call('POST', `${phone.base}/actions`, { actions: [{
      type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' }, actions: [
        { type: 'pointerMove', duration: 0, x: 180, y: 520 }, { type: 'pointerDown', button: 0 },
        { type: 'pointerMove', duration: 250, x: 180, y: 160 }, { type: 'pointerUp', button: 0 }],
    }] }, 60_000);
    const tall = await landing(phone, 'iPhone', screen);
    const small = await control(phone, 'iPhone', screen);
    await sheet(phone, [...tall, ...small], 12, 215, 'review-iphone.jpg');
    // A finger, not a script, is what shrinks Safari's bars. This comes last,
    // since the simulator's driver answers nothing more once a swipe hangs.
    try {
      await phone.go(urls.site);
      await delay(3000);
      for (let i = 0; i < 6; i++) {
        await swipe();
        await delay(700);
      }
      note(`iPhone after swipes: ${JSON.stringify(await phone.run(() => ({ y: Math.round(scrollY), inner: innerHeight, small: document.querySelector('#day').clientHeight })))}`);
    } catch (error) { note(`No swipes: ${error.message}`); }
    await phone.close();
  }
} catch (error) {
  fail(error.stack);
} finally {
  driver.kill();
  site.close();
  dashboard.close();
  site.closeAllConnections();
  dashboard.closeAllConnections();
  await writeFile(join(out, 'safari.txt'), [...notes, ...failures.map((text) => 'FAIL ' + text)].join('\n') + '\n');
}
console.log(failures.length ? `${failures.length} problems in Safari` : 'Safari is fine');
process.exitCode = failures.length ? 1 : 0;

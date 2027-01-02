const menu = document.querySelector('#menu');
const links = document.querySelector('#links');
menu.hidden = false;
function closeMenu() {
  menu.setAttribute('aria-expanded', 'false');
}
menu.addEventListener('click', () => {
  menu.setAttribute('aria-expanded', String(menu.getAttribute('aria-expanded') !== 'true'));
});
links.addEventListener('click', closeMenu);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
    closeMenu();
    menu.focus();
  }
});

for (const box of document.querySelectorAll('.command')) {
  const code = box.querySelector('code');
  const button = document.createElement('button');
  button.textContent = 'Copy';
  button.setAttribute('aria-label', 'Copy ' + box.querySelector('span').textContent);
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  box.prepend(button);
  box.append(status);
  button.addEventListener('click', async () => {
    status.textContent = '';
    try {
      await navigator.clipboard.writeText(code.textContent);
      status.textContent = 'Copied.';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = 'Command selected. Use your device’s Copy action.';
    }
  });
}

const find = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const clamp = n => Math.max(0, Math.min(1, n));
const clockTime = minutes => Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0');
const group = find('.example [role]');
const [minus, plus] = group.querySelectorAll('button');
const output = find('output');
const strips = find('.strips');
const ticks = find('.ticks');
const colours = 'f6d3bd f6e2c8 dfe9e1 c2dfe6 acd5e5 9fcde3 9ccae0 a8cedb bcd3d2 d6d8bf ecd29e f4bf7a f2a263 e6805a c45d61'.split(' ');
for (let i = 0; i < 25; i++) {
  const strip = document.createElement('i');
  strip.style.setProperty('--paper', '#' + colours[Math.round(i * 14 / 24)]);
  strips.append(strip);
  ticks.append(document.createElement('i'));
}

function forecast(n) {
  const minutes = Math.min(300, 100 / (14 * n) * 60);
  const early = 300 - Math.round(minutes);
  const label = !n ? 'No agents' : n === 1 ? '1 agent' : n + ' agents';
  const end = early ? 'Dark at ' + clockTime(1160 - early) + ', ' +
    Math.floor(early / 60) + ' h ' + early % 60 + ' min early.' : 'Light until 19:20.';
  return {lit: minutes / 12, text: label + '. ' + end};
}

const frame = {
  scene: 'hero', p: 0, time: 0, pointer: {x: 0, y: 0, on: 0},
  agents: 1, dark: 25, lamps: new Float32Array(5),
};
let count;
let manual = false;
let fromCount, fromLit, lit, changed;
function setCount(n) {
  if (n === count) return;
  fromCount = frame.agents;
  fromLit = frame.dark;
  changed = performance.now();
  count = n;
  const result = forecast(n);
  lit = result.lit;
  group.querySelector('span').textContent = n;
  minus.disabled = !n;
  plus.disabled = n === 6;
  output.textContent = result.text;
  for (let i = 0; i < 25; i++) strips.children[i].classList.toggle('dark', i >= Math.round(lit));
}
setCount(1);
group.hidden = false;
for (const button of [minus, plus]) {
  button.addEventListener('click', () => {
    manual = true;
    setCount(count + (button === plus ? 1 : -1));
    if (button.disabled) (button === plus ? minus : plus).focus({preventScroll: true});
  });
}

// A browser that will not hand the pixels over gets a sky of loose stars.
function loose(error) {
  console.warn('The stars stay loose: ' + error.message);
  return Float32Array.from({length: 840}, (_, i) => Math.abs(Math.sin(i * 127.1 + 3.7) * 43758.5) % 1);
}

async function word() {
  await document.fonts.load('200px Marcellus', 'wamt');
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 256;
  // Only ever read back, so it stays out of the graphics card.
  const ctx = canvas.getContext('2d', {willReadFrequently: true});
  ctx.font = '340px Marcellus';
  ctx.textAlign = 'center';
  const metrics = ctx.measureText('wamt');
  ctx.fillText('wamt', 512, 128 + (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2, 1000);
  const pixels = ctx.getImageData(0, 0, 1024, 256).data;
  const points = [];
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] > 127) points.push(i / 4);
  }
  const stars = new Float32Array(840);
  for (let i = 0; i < 420; i++) {
    const point = points[Math.floor((i + .5) * points.length / 420)];
    stars[i * 2] = point % 1024 / 1024;
    stars[i * 2 + 1] = Math.floor(point / 1024) / 256;
  }
  return stars;
}

async function picture(url, size) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const texture = document.createElement('canvas');
  texture.width = texture.height = size;
  texture.getContext('2d').drawImage(img, 0, 0, size, size);
  return texture;
}

const root = document.documentElement;
const canvas = find('#day');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const compact = matchMedia('(max-height: 37rem), (max-width: 19.99rem)');
const touch = matchMedia('(pointer: coarse)');
const fine = matchMedia('(pointer: fine)');
const sections = all('main > *, footer').map(el => ({el, scene: el.dataset.scene}));
const stages = sections.filter(s => s.scene);
const at = name => stages.find(s => s.scene === name);
const pages = all('.page');
const rules = all('dl > div');
const header = find('header');
const title = find('h1');
const lead = find('.lead');
const actions = find('.actions');
const times = find('.forecast');
const captions = all('.caption');
const blackout = find('.blackout');
const ask = find('.ask');
const caught = find('.caught');
const night = find('.night p');
const rulesText = [find('.lamps .title'), find('dl')];
const example = find('.example');
const feast = find('.agents .title');
const dawn = find('.dawn h2');
const clock = find('.clock span');
const hint = find('.hint');
const target = {x: 0, y: 0, on: 0};
let day, active, raf, generation = 0;
let width, height, ratio, end;
let timer, last, busyUntil = 0, idleUntil = 0;
let samples = 0, total = 0, before = 0, fixedRatio = false;
const fullRatio = () => Math.min(1.75, devicePixelRatio);
const install = sections.find(s => s.el.id === 'install');
const shortcut = find('.shortcut');
const rail = matchMedia('(min-width: 56rem)');
const cover = find('.book');
let previousY = scrollY, peak = scrollY;
let scrolled = scrollY > 0;
const rises = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting || !day) continue;
    entry.target.classList.add('rise');
    rises.unobserve(entry.target);
  }
});

function fade(el, strength, lift = 0) {
  if (el === header || el === actions) el.style.pointerEvents = strength ? '' : 'none';
  el.style.opacity = strength;
  if (lift) el.style.translate = '0 ' + (strength - 1) * lift + 'px';
}

// Bites cut the title with the same mouthfuls that the scene takes from the sky.
let mouthfuls, biteOpen, cut = '';
function bite(p) {
  let mask = '';
  const bites = mouthfuls?.[Number(width < height)];
  if (bites && p > .04) {
    const box = title.offsetLeft, top = title.offsetTop;
    const side = Math.max(width, height);
    for (let i = 0; i < bites.length; i++) {
      const open = Math.round(biteOpen(i, p) * 8) / 8;
      if (!open) continue;
      const [x, y, r] = bites[i];
      const size = Math.round(r * side * open);
      mask += (mask && ', ') + `radial-gradient(circle at ${Math.round(x * width - box)}px ${Math.round(y * height - top)}px, transparent ${size}px, black ${size + 1}px)`;
    }
  }
  if (mask === cut) return;
  cut = mask;
  title.style.maskImage = title.style.webkitMaskImage = mask;
}
const span = (p, from, to, soft = .012) => clamp((p - from) / soft) * clamp((to - p) / soft);

function hero(p) {
  fade(header, clamp(1 - (p / .045) ** 3));
  fade(title, clamp((.325 - p) / .02));
  fade(lead, clamp(1 - (Math.max(0, p - .02) / .035) ** 2));
  fade(actions, clamp(1 - p / .045));
  fade(times, clamp(1 - p / .045));
  bite(p);
  title.toggleAttribute('data-bitten', p > .045);
  fade(blackout, span(p, .412, .492));
  blackout.style.scale = 1 + .12 * clamp((p - .41) / .085);
  fade(ask, span(p, .505, .672));
  fade(caught, span(p, .712, .83, .006));
  caught.style.scale = 1 + .35 * (1 - clamp((p - .71) / .014)) ** 2;
  fade(captions[0], Number(p >= .88 && p <= .99));
}

// The hour each part after the first screen starts: one day, into the next morning.
const hours = [8, 10, 14, 20.3, 22.5, 25, 29.3, 31, 31.5, 32];
function hour(y) {
  const i = sections.findLastIndex(s => s.top <= y);
  if (!i) return 1160;
  const to = Math.min(sections[i + 1]?.top ?? end, end);
  const t = clamp((y - sections[i].top) / (to - sections[i].top || 1));
  return 60 * (hours[i - 1] + (hours[i] - hours[i - 1]) * t);
}

// Two stages can share the screen. Each is drawn on its own side of the line
// between them, and stays put while the line moves.
const ahead = {...frame};
let next, line;
function pose(state, stage, y) {
  state.scene = stage.scene;
  state.p = clamp((y - stage.top) / stage.travel);
}
function paint() {
  let moving = day.draw(frame, 0, line);
  if (next) {
    for (const key of ['time', 'agents', 'dark']) ahead[key] = frame[key];
    if (day) moving = day.draw(ahead, line, height) || moving;
  }
  return moving;
}

function update() {
  if (!day) return;
  const y = scrollY;
  const between = y >= stages[0].bottom && y < install.top;
  if (!between || y > previousY) peak = y;
  shortcut.hidden = !between || peak - y <= 60 ||
    (!rail.matches && !stages.some(s => y >= s.top && y <= s.top + s.travel));
  previousY = y;
  active = stages.find(s => y + height > s.top && y < s.bottom);
  // Whole pixels can leave two neighbours one apart.
  next = active && stages.find(s => s !== active && Math.abs(s.top - active.bottom) < 2 && y + height > s.top);
  if (active) {
    pose(frame, active, y);
    if (next) pose(ahead, next, y);
    line = next ? next.top - y : height;
    // The page behind the canvas shows under a phone's shrunken toolbar.
    root.dataset.scene = (next || active).scene;
    root.toggleAttribute('data-blue', active.scene === 'hero' && frame.p >= .9);
  }
  const first = stages[0];
  const p = clamp(y / first.travel);
  hero(p);
  const minute = Math.round(y <= first.travel
    ? 980 + 55 * clamp(p / .31) + 125 * clamp((p - .84) / .12)
    : hour(y)) % 1440;
  const label = clockTime(minute);
  if (clock.textContent !== label) clock.textContent = label;
  ticks.style.setProperty('--sun', (minute + 1080) % 1440 / 14.4 + '%');
  const fan = at('agents'), lamps = at('lamps'), dark = at('night'), sunrise = at('dawn'), book = at('book');
  if (active === fan && !manual) {
    const step = Math.floor(clamp((y - fan.top + .5) / fan.travel) * 4);
    setCount(1 + Math.min(3, step));
  }
  // The picture stays put while words come and go, so they would cross it.
  const leaving = stage => 1 - clamp((y - stage.top - stage.travel) / (height * .1));
  const arriving = stage => clamp((y - stage.top) / (height * .12) + 1);
  fade(feast, arriving(fan));
  fade(example, Math.min(arriving(fan), leaving(fan)));
  const turn = clamp((y - book.top) / book.travel);
  // The sticky book slides at either end. The canvas stays fixed.
  if (active === book || next === book) {
    const slide = Math.min(0, y - book.top) + Math.max(0, y - book.top - book.travel);
    cover.style.setProperty('--slide', slide + 'px');
  }
  const open = turn > .915 ? 5 : Math.min(4, Math.max(0, Math.floor((turn - .03) / .17)));
  const still = y > book.top - height * .06 && (open === 5 || turn - .03 - open * .17 < .14);
  for (let i = 0; i < 6; i++) pages[i].classList.toggle('open', i === open && still);
  const watch = clamp((y - lamps.top) / lamps.travel);
  for (let i = 0; i < 5; i++) {
    const on = watch >= (.22 + .14 * i) * .72 - .0015;
    frame.lamps[i] = Number(on);
    rules[i].classList.toggle('lit', on);
  }
  for (const el of rulesText) fade(el, clamp((.735 - watch) / .025));
  fade(night, y >= dark.top + dark.travel * .55 - .5 ? leaving(dark) : 0);
  fade(dawn, Number(y > sunrise.top + sunrise.travel * .55 + .5));
  wake();
}

function sleep() {
  clearTimeout(timer);
  cancelAnimationFrame(raf);
  raf = timer = last = null;
}

function wake(animate = true) {
  if (!day || !active || document.hidden) return sleep();
  clearTimeout(timer);
  if (animate) idleUntil = performance.now() + 6000;
  raf ??= requestAnimationFrame(draw);
}

// Compare consecutive batches of busy frames. A capped display gains
// nothing from smaller buffers, so undo the trial and stop testing.
function sample(elapsed) {
  if (fixedRatio || (!before && ratio <= .75)) return;
  total += elapsed;
  if (++samples < 20) return;
  const average = total / samples;
  samples = total = 0;
  if (before && average > before * .85) {
    fixedRatio = true;
    ratio = fullRatio();
  } else {
    before = 0;
    if (average <= 28 || ratio <= .75) return;
    before = average;
    ratio = Math.max(.75, ratio - .25);
  }
  day.resize(width, height, ratio);
  last = null;
}

function draw(now) {
  raf = null;
  const elapsed = last == null ? 16 : now - last;
  frame.time = now / 1000;
  const t = frame.scene === 'agents' ? 1 - (1 - clamp((now - changed) / 600)) ** 3 : 1;
  frame.agents = t === 1 ? count : fromCount + (count - fromCount) * t;
  frame.dark = t === 1 ? lit : fromLit + (lit - fromLit) * t;
  let busy = now < busyUntil || frame.agents !== count || frame.dark !== lit;
  for (const key in target) {
    const gap = (target[key] - frame.pointer[key]) * Math.exp(-elapsed / 110);
    frame.pointer[key] = Math.abs(gap) < .001 ? target[key] : target[key] - gap;
    if (frame.pointer[key] !== target[key]) busy = true;
  }
  const continuous = last != null && busy;
  last = busy ? now : null;
  if (continuous) sample(elapsed);
  const animated = paint();
  if (busy) raf = requestAnimationFrame(draw);
  else if (animated && now < idleUntil) {
    timer = setTimeout(() => { raf = requestAnimationFrame(draw); }, 40);
  }
}

function bounds() {
  for (const s of sections) {
    s.top = s.el.offsetTop;
    s.size = s.el.offsetHeight;
    s.bottom = s.top + s.size;
    s.travel = s.scene ? s.size - s.el.firstElementChild.offsetHeight : 0;
  }
}

// Keep the same moment on stage, or the same part of a moving sheet.
function position(y) {
  const index = sections.findLastIndex(s => s.top <= y + .5);
  if (index < 0) return;
  const s = sections[index];
  const offset = Math.max(0, y - s.top);
  if (offset <= s.travel) return {index, progress: offset / (s.travel || 1)};
  return {index, fraction: (offset - s.travel) / (s.size - s.travel)};
}

function restore(pos) {
  if (!pos) return;
  const s = sections[pos.index];
  if (!s) return;
  const offset = pos.progress != null ? pos.progress * s.travel :
    s.travel + pos.fraction * (s.size - s.travel);
  scrollTo(0, s.top + offset);
}

function measure() {
  if (!day) return;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const resized = width !== w || (!touch.matches && height !== h);
  const pos = resized && width ? position(scrollY) : null;
  bounds();
  if (resized) {
    width = w;
    height = h;
    ratio = fullRatio();
    samples = total = before = 0;
    last = null;
    day.resize(width, height, ratio);
    restore(pos);
  }
  end = root.scrollHeight - height;
  update();
}

window.addEventListener('pointermove', event => {
  wake();
  if (!day || !fine.matches) return;
  target.x = 2 * event.clientX / width - 1;
  target.y = 2 * event.clientY / height - 1;
  target.on = 1;
}, {passive: true});
document.addEventListener('pointerleave', () => { target.on = 0; wake(); }, {passive: true});
window.addEventListener('click', () => wake());
window.addEventListener('scroll', () => {
  if (paused && scrollY !== paused.y) paused = null;
  scrolled = true;
  busyUntil = performance.now() + 300;
  hint.classList.remove('show');
  update();
}, {passive: true});
let viewportWidth = innerWidth;
let cramped = compact.matches;
window.addEventListener('resize', () => {
  if (touch.matches && viewportWidth === innerWidth) return wake();
  viewportWidth = innerWidth;
  if (cramped !== compact.matches) {
    cramped = compact.matches;
    if (cramped) stop();
    else start();
  } else measure();
}, {passive: true});
window.addEventListener('pageshow', measure);
document.addEventListener('focusin', event => {
  if (!day || !event.target.matches(':focus-visible')) return;
  const stage = stages.find(s => s.el.contains(event.target));
  if (!stage) return;
  if (stage.scene === 'hero') scrollTo(0, 0);
  else if (stage.scene === 'book') turnTo(pages.findIndex(page => page.contains(event.target)));
  else if (scrollY < stage.top || scrollY > stage.top + stage.travel) {
    scrollTo(0, stage.top + stage.travel * .25);
  }
  update();
});
document.addEventListener('visibilitychange', update);
// A link to a page of the book opens it there.
function turnTo(i) {
  const book = at('book');
  scrollTo(0, book.top + book.travel * (i === 5 ? .97 : .1 + .17 * i));
}
function follow() {
  const i = day ? pages.findIndex(page => '#' + page.id === location.hash) : -1;
  if (i >= 0) turnTo(i);
  return i >= 0;
}
window.addEventListener('hashchange', follow);
document.addEventListener('click', event => {
  const link = event.target.closest?.('a[href^="#"]');
  if (link && link.hash === location.hash && follow()) event.preventDefault();
});
new ResizeObserver(measure).observe(document.body);

// A history traversal can restore scroll before the tall stages exist.
let paused;
let saved = performance.getEntriesByType('navigation')[0]?.type === 'back_forward'
  ? history.state?.dayPosition : null;
window.addEventListener('pagehide', () => {
  bounds();
  history.replaceState({...history.state, dayPosition: paused?.pos || position(scrollY)}, '');
});

function switchLayout(enabled) {
  if (enabled) bounds();
  // A small scroll before WebGL loads should not skip the whole hero.
  const y = scrollY;
  const entering = enabled && y < stages[0].bottom;
  const pos = saved || paused?.pos || (entering ? null : position(y));
  const anchor = document.getElementById(location.hash.slice(1));
  const aligned = !saved && !paused && anchor && Math.abs(anchor.getBoundingClientRect().top) < 1;
  saved = null;
  root.classList.toggle('day', enabled);
  bounds();
  if (aligned) {
    if (!follow()) anchor.scrollIntoView();
  } else if (!pos && entering) scrollTo(0, y);
  else restore(pos);
  paused = !enabled && pos?.progress != null ? {pos, y: scrollY} : null;
}

function stop() {
  generation++;
  sleep();
  shortcut.hidden = true;
  root.removeAttribute('data-blue');
  const old = day;
  day = null;
  rises.disconnect();
  if (root.classList.contains('day')) switchLayout(false);
  hero(0);
  fade(dawn, 1);
  fade(night, 1);
  fade(example, 1);
  fade(feast, 1);
  delete root.dataset.scene;
  old?.destroy();
}

async function start() {
  if (reduced.matches || cramped || day) return;
  const id = ++generation;
  try {
    const [{createDay, BITES, biteOpen: opened}, stars] = await Promise.all([import('/day.js'), word().catch(loose)]);
    if (generation !== id) return;
    let ready;
    const idle = new Promise(resolve => { ready = resolve; });
    mouthfuls = BITES;
    biteOpen = opened;
    const screen = name => '/img/screenshots/' + name + '.webp?v=daylight2';
    day = createDay(canvas, {
      stars,
      board: {dark: screen('now-dark'), light: screen('now-light')},
      book: {
        pages: ['now', 'spend', 'agents', 'prs', 'board'].map(name => screen(name + '-light')),
        dark: screen('now-dark'),
        project(w, h, matrix) {
          cover.style.setProperty('--card-width', w + 'px');
          cover.style.setProperty('--card-height', h + 'px');
          cover.style.setProperty('--card', 'matrix3d(' + matrix + ')');
        },
      },
      // The pictures in the book are over half as wide as the screen.
      async load(url, size = width * devicePixelRatio > 1200 ? 2048 : 1024) {
        await idle;
        if (id === generation) return picture(url, size);
      },
      changed: () => wake(false),
      lost() { if (id === generation) stop(); },
    });
    if (!day) throw Error('no WebGL');
    width = height = 0;
    switchLayout(true);
    measure();
    if (active) paint();
    if (!day) return;
    for (const h of all('.sheet h2, .sheet h3')) rises.observe(h);
    if (window.requestIdleCallback) window.requestIdleCallback(ready, {timeout: 1500});
    else setTimeout(ready, 100);
    setTimeout(() => {
      if (id === generation && !scrolled && !scrollY) hint.classList.add('show');
    }, 3500);
  } catch (error) {
    if (id !== generation) return;
    console.warn('The page stays flat: ' + error.message);
    stop();
  }
}
canvas.addEventListener('webglcontextrestored', start);
reduced.addEventListener('change', () => reduced.matches ? stop() : start());
start();

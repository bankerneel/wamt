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

async function word() {
  await document.fonts.load('200px Marcellus', 'wamt');
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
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
const shots = all('.shot').map(el => ({el}));
const rules = all('dl > div');
const header = find('header');
const title = find('h1');
const lead = find('.lead');
const actions = find('.actions');
const times = find('.forecast');
const captions = all('.caption');
const night = find('.night p');
const example = find('.example');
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

function hero(p) {
  fade(header, clamp(1 - (p / .095) ** 3));
  const strength = clamp(1 - (Math.max(0, p - .03) / .13) ** 4);
  fade(title, strength, 48);
  fade(lead, strength, 48);
  fade(actions, clamp(1 - p / .09));
  fade(times, clamp(1 - p / .095));
  fade(captions[0], Number(p >= .24 && p <= .48));
  fade(captions[1], Number(p >= .72 && p <= .98));
}

// The hour each part after the first screen starts: one day, into the next morning.
const hours = [8, 11, 14.5, 18, 20.5, 22, 24.5, 29, 31, 31.5, 32];
function hour(y) {
  const i = sections.findLastIndex(s => s.top <= y);
  if (!i) return 1160;
  const to = Math.min(sections[i + 1]?.top ?? end, end);
  const t = clamp((y - sections[i].top) / (to - sections[i].top || 1));
  return 60 * (hours[i - 1] + (hours[i] - hours[i - 1]) * t);
}

function update() {
  if (!day) return;
  const y = scrollY;
  const between = y >= stages[0].bottom && y < install.top;
  if (!between || y > previousY) peak = y;
  shortcut.hidden = !between || peak - y <= 60;
  previousY = y;
  active = stages.find(s => y + height > s.top && y < s.bottom);
  if (active) {
    if (root.dataset.scene !== active.scene) {
      frame.scene = active.scene;
      root.dataset.scene = active.scene;
    }
    frame.p = clamp((y - active.top) / active.travel);
    root.toggleAttribute('data-blue', active.scene === 'hero' && frame.p >= .74);
  }
  const p = clamp(y / stages[0].travel);
  hero(p);
  const minute = Math.round(y <= stages[0].travel
    ? 980 + 55 * clamp(p / .4) + 125 * clamp((p - .68) / .26)
    : hour(y)) % 1440;
  const label = clockTime(minute);
  if (clock.textContent !== label) clock.textContent = label;
  ticks.style.setProperty('--sun', (minute + 1080) % 1440 / 14.4 + '%');
  if (active?.scene === 'agents' && !manual) {
    const step = Math.floor(clamp((y - active.top + .5) / active.travel) * 4);
    setCount(1 + Math.min(3, step));
  }
  // On its way out this would cross the slats, which stay put.
  fade(example, 1 - clamp((y - stages[1].top - stages[1].travel) / (height * .15)));
  for (let i = 0; i < 5; i++) {
    const on = y >= stages[2].top + stages[2].travel * (.22 + .14 * i) - .5;
    frame.lamps[i] = Number(on);
    rules[i].classList.toggle('lit', on);
  }
  fade(night, Number(y >= stages[3].top + stages[3].travel * .55 - .5));
  fade(dawn, Number(y > stages[4].top + stages[4].travel * .5 + .5));
  for (const shot of shots) {
    const tilt = 24 * clamp(((shot.top - y) / height - .22) / .78);
    shot.el.style.setProperty('--tilt', tilt + 'deg');
  }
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
  const animated = day.draw(frame);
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
  for (const shot of shots) {
    const rect = shot.el.getBoundingClientRect();
    shot.top = rect.top + scrollY;
    shot.left = rect.left;
    shot.width = rect.width;
    shot.height = rect.height;
  }
  end = root.scrollHeight - height;
  update();
}

for (const shot of shots) {
  shot.el.addEventListener('pointermove', event => {
    if (!day || !fine.matches) return;
    shot.el.style.setProperty('--x', 3 - 6 * clamp((event.clientY + scrollY - shot.top) / shot.height) + 'deg');
    shot.el.style.setProperty('--y', 6 * clamp((event.clientX - shot.left) / shot.width) - 3 + 'deg');
  }, {passive: true});
  shot.el.addEventListener('pointerleave', () => {
    shot.el.style.removeProperty('--x');
    shot.el.style.removeProperty('--y');
  }, {passive: true});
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
  else if (scrollY < stage.top || scrollY > stage.top + stage.travel) {
    scrollTo(0, stage.top + stage.travel * .25);
  }
  update();
});
document.addEventListener('visibilitychange', update);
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
  if (aligned) anchor.scrollIntoView();
  else if (!pos && entering) scrollTo(0, y);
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
  delete root.dataset.scene;
  old?.destroy();
}

async function start() {
  if (reduced.matches || cramped || day) return;
  const id = ++generation;
  try {
    const [{createDay}, stars] = await Promise.all([import('/day.js'), word()]);
    if (generation !== id) return;
    let ready;
    const idle = new Promise(resolve => { ready = resolve; });
    day = createDay(canvas, {
      stars,
      board: {dark: '/img/screenshots/now-dark.webp?v=daylight2', light: '/img/screenshots/now-light.webp?v=daylight2'},
      async load(url, size) {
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
    if (active) day.draw(frame);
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

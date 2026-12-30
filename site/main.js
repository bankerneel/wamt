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

const boards = new Map();
async function picture(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const texture = document.createElement('canvas');
  texture.width = texture.height = 2048;
  texture.getContext('2d').drawImage(img, 0, 0, 2048, 2048);
  return texture;
}

const root = document.documentElement;
const canvas = find('#day');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const fine = matchMedia('(pointer: fine)');
const stages = all('.stage').map(el => ({el, scene: el.dataset.scene}));
const shots = all('.shot').map(el => ({el}));
const rules = all('dl > div');
const header = find('header');
const title = find('h1');
const lead = find('.lead');
const actions = find('.actions');
const times = find('.forecast');
const captions = all('.caption');
const dawn = find('.dawn h2');
const clock = find('.clock span');
const hint = find('.hint');
const target = {x: 0, y: 0, on: 0};
let day, active, raf, generation = 0;
let width, height, ratio, end, last = 0, slow = 0;
let scrolled = scrollY > 0;
const rises = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting || !day) continue;
    entry.target.classList.add('rise');
    rises.unobserve(entry.target);
  }
});

function fade(el, strength, lift = 0) {
  el.style.visibility = strength ? '' : 'hidden';
  el.style.opacity = strength;
  el.style.translate = '0 ' + (strength - 1) * lift + 'px';
}

function hero(p) {
  fade(header, clamp(1 - (p / .095) ** 3));
  const strength = clamp(1 - (Math.max(0, p - .03) / .13) ** 4);
  fade(title, strength, 48);
  fade(lead, strength, 48);
  fade(actions, clamp(1 - p / .09));
  fade(times, clamp(1 - p / .095));
  captions[0].style.visibility = p >= .28 && p <= .46 ? 'visible' : 'hidden';
  captions[1].style.visibility = p >= .72 && p <= .92 ? 'visible' : 'hidden';
}

function update() {
  if (!day) return;
  const y = scrollY;
  active = stages.find(s => y + height > s.top && y < s.bottom);
  if (active) {
    frame.scene = active.scene;
    frame.p = clamp((y - active.top) / active.travel);
  }
  const p = clamp(y / stages[0].travel);
  hero(p);
  const minute = Math.round(y <= stages[0].travel
    ? 980 + 55 * clamp(p / .4) + 125 * clamp((p - .68) / .26)
    : 860 + 300 * clamp((y - stages[0].travel) / (end - stages[0].travel)));
  const label = clockTime(minute);
  if (clock.textContent !== label) clock.textContent = label;
  ticks.style.setProperty('--sun', (minute - 860) / 3 + '%');
  if (active?.scene === 'agents' && !manual) {
    const step = Math.floor(clamp((y - active.top + .5) / active.travel) * 4);
    setCount(1 + Math.min(3, step));
  }
  for (let i = 0; i < 5; i++) {
    const on = y >= stages[2].top + stages[2].travel * (.22 + .14 * i) - .5;
    frame.lamps[i] = Number(on);
    rules[i].classList.toggle('lit', on);
  }
  dawn.style.visibility = y > stages[4].top + stages[4].travel * .5 + .5 ? '' : 'hidden';
  for (const shot of shots) {
    const tilt = 24 * clamp(((shot.top - y) / height - .22) / .78);
    shot.el.style.setProperty('--tilt', tilt + 'deg');
  }
  if (active && !document.hidden && !raf) raf = requestAnimationFrame(draw);
  if (!active || document.hidden) {
    cancelAnimationFrame(raf);
    raf = last = 0;
  }
}

function draw(now) {
  const elapsed = last ? now - last : 16;
  last = now;
  slow = elapsed > 28 ? slow + 1 : Math.max(0, slow - 1);
  if (slow >= 12 && ratio > .75) {
    ratio = Math.max(.75, ratio - .25);
    day.resize(width, height, ratio);
    slow = 0;
  }
  frame.time = now / 1000;
  const t = 1 - (1 - clamp((now - changed) / 600)) ** 3;
  frame.agents = fromCount + (count - fromCount) * t;
  frame.dark = fromLit + (lit - fromLit) * t;
  const ease = 1 - Math.exp(-elapsed / 110);
  for (const key in target) frame.pointer[key] += (target[key] - frame.pointer[key]) * ease;
  day.draw(frame);
  if (day && active && !document.hidden) raf = requestAnimationFrame(draw);
}

function measure() {
  if (!day) return;
  if (width !== innerWidth || height !== innerHeight) {
    width = innerWidth;
    height = innerHeight;
    day.resize(width, height, ratio);
  }
  for (const s of stages) {
    s.top = s.el.offsetTop;
    s.bottom = s.top + s.el.offsetHeight;
    s.travel = s.el.offsetHeight - s.el.firstElementChild.offsetHeight;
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
  if (!day || !fine.matches) return;
  target.x = 2 * event.clientX / width - 1;
  target.y = 2 * event.clientY / height - 1;
  target.on = 1;
}, {passive: true});
document.addEventListener('pointerleave', () => { target.on = 0; }, {passive: true});
window.addEventListener('scroll', () => {
  scrolled = true;
  hint.classList.remove('show');
  update();
}, {passive: true});
window.addEventListener('resize', measure, {passive: true});
document.addEventListener('visibilitychange', update);
new ResizeObserver(measure).observe(document.body);

function switchLayout(enabled) {
  const section = [...document.querySelectorAll('main > *, footer')].reverse()
    .find(el => el.getBoundingClientRect().top <= 0);
  const before = section?.getBoundingClientRect().top || 0;
  root.classList.toggle('day', enabled);
  if (section && scrollY) {
    const offset = section.matches('.stage') ? Math.min(-before, Math.max(0, section.offsetHeight - innerHeight)) : -before;
    scrollTo(0, section.offsetTop + offset);
  }
}

function stop() {
  generation++;
  cancelAnimationFrame(raf);
  raf = last = 0;
  const old = day;
  day = null;
  rises.disconnect();
  if (root.classList.contains('day')) switchLayout(false);
  hero(0);
  dawn.style.visibility = '';
  old?.destroy();
}

async function start() {
  if (reduced.matches) return;
  const id = ++generation;
  try {
    const [{createDay}, stars] = await Promise.all([import('/day.js'), word()]);
    if (generation !== id) return;
    let ready;
    const idle = new Promise(resolve => { ready = resolve; });
    day = createDay(canvas, {
      stars,
      board: {dark: '/img/screenshots/now-dark.webp?v=daylight2', light: '/img/screenshots/now-light.webp?v=daylight2'},
      async load(url) {
        await idle;
        if (!boards.has(url)) boards.set(url, picture(url));
        return boards.get(url);
      },
      lost() { if (id === generation) stop(); },
    });
    if (!day) throw Error('no WebGL');
    ratio = Math.min(1.75, devicePixelRatio);
    width = innerWidth;
    height = innerHeight;
    day.resize(width, height, ratio);
    frame.scene = 'hero';
    frame.p = 0;
    day.draw(frame);
    if (!day) return;
    switchLayout(true);
    measure();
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
reduced.addEventListener('change', () => reduced.matches ? stop() : start());
start();

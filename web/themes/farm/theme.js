// 田园主题特效。由 app.js 在选中主题时 import，切走时调用 unmount 清理干净。
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const root = document.documentElement;
let cleanups = [];
const later = fn => cleanups.push(fn);
function listen(target, ev, fn) { target.addEventListener(ev, fn); later(() => target.removeEventListener(ev, fn)); }
function every(ms, fn) { const id = setInterval(fn, ms); later(() => clearInterval(id)); }
const pages = () => [...document.querySelectorAll('.page')];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
let night = 0;

// ---------- 天色与日晷 ----------
const ramp = (h, a, b) => Math.max(0, Math.min(1, (h - a) / (b - a)));
function sky() {
  const d = new Date(), h = d.getHours() + d.getMinutes() / 60;
  // 18:30–20:00 渐入夜，5:00–6:30 渐亮
  night = h >= 12 ? ramp(h, 18.5, 20) : 1 - ramp(h, 5, 6.5);
  const dusk = Math.max(0, 1 - Math.abs(h - 18.6) / 1.2, 1 - Math.abs(h - 6) / 1);
  root.style.setProperty('--fm-night', night.toFixed(3));
  root.style.setProperty('--fm-dusk', (dusk * 0.9).toFixed(3));

  const dial = document.querySelector('.fm-dial');
  if (!dial) return;
  const isDay = h >= 6 && h < 18;
  const t = isDay ? (h - 6) / 12 : ((h - 18 + 24) % 24) / 12;
  dial.style.setProperty('--fm-x', t.toFixed(3));
  dial.style.setProperty('--fm-y', (1 - Math.sin(Math.PI * t)).toFixed(3));
  dial.querySelector('.orb').className = 'orb ' + (isDay ? 'sun' : 'moon');
  dial.querySelector('.lbl').textContent =
    h < 5 ? '深夜' : h < 8 ? '清晨' : h < 11 ? '上午' : h < 13 ? '中午' : h < 17 ? '下午' : h < 19.5 ? '傍晚' : '夜晚';
}
function mountDial() {
  const dial = document.createElement('div');
  dial.className = 'fm-dial';
  dial.innerHTML = '<div class="arc"></div><div class="orb sun"></div><span class="lbl"></span>';
  document.getElementById('clock').before(dial);
  later(() => dial.remove());
  later(() => { root.style.removeProperty('--fm-night'); root.style.removeProperty('--fm-dusk'); });
}

// ---------- 粒子：白天飘花瓣，夜里萤火虫 ----------
function particles() {
  const cv = document.createElement('canvas');
  cv.className = 'fm-particles';
  document.querySelector('.glow').after(cv);
  later(() => cv.remove());
  const ctx = cv.getContext('2d');
  const PETAL = ['#ffb7d5', '#ffffff', '#ffe066', '#ff9ec4'];
  let W = 0, H = 0, ps = [], timer = 0;
  const spawn = (p = {}) => Object.assign(p, {
    x: Math.random() * W, y: Math.random() * H, vx: .3 + Math.random() * .6, vy: .4 + Math.random() * .7,
    s: Math.random() < .5 ? 4 : 6, c: PETAL[(Math.random() * PETAL.length) | 0], ph: Math.random() * 6.3,
  });
  const size = () => { W = cv.width = Math.ceil(innerWidth / 2); H = cv.height = Math.ceil(innerHeight / 2); ps = Array.from({ length: 22 }, () => spawn()); };
  // 半分辨率画布再放大，粒子自然是大像素
  cv.style.width = '100%'; cv.style.height = '100%';
  size(); listen(window, 'resize', size);
  // 用定时器而不是 requestAnimationFrame：后者在 120Hz 屏上每秒唤醒 120 次，24 小时常亮很费电
  const frame = () => {
    timer = setTimeout(frame, 40); // 约 25 帧
    if (document.hidden || root.dataset.dim) return; // 后台或夜间调暗时不画
    ctx.clearRect(0, 0, W, H);
    const isNight = night > .5;
    for (const p of ps) {
      p.ph += .05;
      if (isNight) {
        // 萤火虫：慢慢游走，忽明忽暗
        p.x += Math.cos(p.ph * .7) * .35; p.y += Math.sin(p.ph * .5) * .25;
        if (p.x < 0 || p.x > W || p.y < H * .35 || p.y > H) spawn(p), p.y = H * (.45 + Math.random() * .5);
        const a = (Math.sin(p.ph * 1.3) + 1) / 2;
        ctx.fillStyle = `rgba(255,240,120,${(a * .35).toFixed(2)})`; ctx.fillRect(Math.round(p.x) - 2, Math.round(p.y) - 2, 5, 5);
        ctx.fillStyle = `rgba(255,252,190,${(.3 + a * .7).toFixed(2)})`; ctx.fillRect(Math.round(p.x) - 1, Math.round(p.y) - 1, 2, 2);
      } else {
        // 花瓣：斜着飘落，左右摆动
        p.x += p.vx + Math.sin(p.ph) * .5; p.y += p.vy;
        if (p.y > H + 4 || p.x > W + 4) { spawn(p); p.y = -4; p.x = Math.random() * W * .8; }
        ctx.fillStyle = p.c;
        const w = Math.sin(p.ph * 2) > 0 ? p.s / 2 : p.s / 4; // 翻转
        ctx.fillRect(Math.round(p.x), Math.round(p.y), Math.max(1, Math.round(w)), p.s / 2);
      }
    }
  };
  frame();
  later(() => clearTimeout(timer));
}

// ---------- 数值上涨：弹跳 + 飘出 +N；会话完成：撒星星 ----------
const prevNum = new Map(), prevStatus = new Map();
const UNIT = { K: 1e3, M: 1e6, B: 1e9 };
function parseNum(t) {
  const m = String(t).replace(/,/g, '').match(/(-?\d+(?:\.\d+)?)\s*([KMB])?/);
  return m ? Number(m[1]) * (UNIT[m[2]] || 1) : NaN;
}
function shortNum(n) {
  if (typeof window.fmt === 'function') return window.fmt(n);
  return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : String(Math.round(n));
}
function floatText(node, text) {
  const r = node.getBoundingClientRect();
  if (!r.width) return;
  const f = document.createElement('div');
  f.className = 'fm-float'; f.textContent = text;
  f.style.left = `${r.left + r.width / 2}px`; f.style.top = `${r.top - 6}px`;
  document.body.appendChild(f);
  setTimeout(() => f.remove(), 1400);
}
function sparkle(node) {
  const r = node.getBoundingClientRect();
  if (!r.width) return;
  const COLORS = ['#ffd23f', '#ff9f1c', '#6fd13a', '#fffbea'];
  for (let k = 0; k < 14; k++) {
    const s = document.createElement('div');
    s.className = 'fm-spark';
    s.style.background = COLORS[k % COLORS.length];
    s.style.left = `${r.left + r.width / 2}px`; s.style.top = `${r.top + r.height / 2}px`;
    document.body.appendChild(s);
    const a = (k / 14) * Math.PI * 2, d = 40 + Math.random() * 50;
    s.animate([{ transform: 'translate(0,0)', opacity: 1 }, { transform: `translate(${Math.cos(a) * d}px, ${Math.sin(a) * d - 20}px)`, opacity: 0 }],
      { duration: 900, easing: 'steps(8)', fill: 'forwards' }).onfinish = () => s.remove();
  }
}
function onRender() {
  // 状态标签里原来的 ⚠ ✓ ○ 等符号交给作物图标表示
  document.querySelectorAll('.pill').forEach(pill => pill.childNodes.forEach(n => {
    if (n.nodeType === 3) n.textContent = n.textContent.replace(/^[^\p{L}\p{N}]+/u, '');
  }));
  const seen = new Map();
  document.querySelectorAll('.page .pct, .page .bignum, .page .kv .v').forEach(n => {
    const host = n.closest('[id]')?.id || 'x';
    const i = seen.get(host) || 0; seen.set(host, i + 1);
    const key = `${host}:${i}`, v = parseNum(n.textContent), old = prevNum.get(key);
    prevNum.set(key, v);
    if (reduced || old == null || isNaN(v) || isNaN(old) || v <= old) return;
    n.classList.add('fm-pop');
    if (n.closest('.page') === pages()[currentPage]) {
      floatText(n, '+' + (n.classList.contains('pct') ? `${Math.round(v - old)}%` : shortNum(v - old)));
    }
  });
  document.querySelectorAll('.session').forEach(card => {
    const key = card.dataset.key;
    const status = card.querySelector('.pill')?.classList[1];
    if (!key) return;
    if (prevStatus.has(key) && prevStatus.get(key) !== 'done' && status === 'done' && !reduced) sparkle(card);
    prevStatus.set(key, status);
  });
  pages().forEach(p => p.querySelectorAll('.card').forEach((c, i) => c.style.setProperty('--i', i)));
}

let currentPage = 0;
function enterPage(i) {
  currentPage = i;
  const p = pages()[i];
  if (!p || reduced) return;
  p.classList.remove('fm-enter'); void p.offsetWidth; p.classList.add('fm-enter');
  setTimeout(() => p.classList.remove('fm-enter'), 1200);
}

export default {
  mount() {
    mountDial();
    sky();
    every(60000, sky);
    if (!reduced) particles();
    listen(document, 'aid:render', onRender);
    listen(document, 'aid:page', e => enterPage(e.detail));
  },
  unmount() {
    cleanups.forEach(fn => fn()); cleanups = [];
    prevNum.clear(); prevStatus.clear();
    pages().forEach(p => p.classList.remove('fm-enter'));
  },

  // 像素圆环：按格子画，横向相邻同色格合并成一条，减少节点
  ring(pct, color, size, caption) {
    const p = Math.max(0, Math.min(100, pct)) / 100;
    const cell = Math.max(3, Math.round(size / 36)), N = Math.floor(size / cell), c = N / 2;
    const rO = c - 1.5, rI = rO - 3.2;
    const OUT = '#5a3418', OFF = '#e6c88c', HI = 'rgba(255,255,255,.35)';
    let rects = '';
    for (let y = 0; y < N; y++) {
      let run = null;
      const flush = () => { if (run) rects += `<rect x="${run.x * cell}" y="${y * cell}" width="${run.w * cell}" height="${cell}" fill="${run.f}"/>`; run = null; };
      for (let x = 0; x < N; x++) {
        const dx = x + .5 - c, dy = y + .5 - c, d = Math.hypot(dx, dy);
        let f = null;
        if (d >= rI && d <= rO) {
          let a = Math.atan2(dx, -dy); if (a < 0) a += Math.PI * 2;
          f = a / (Math.PI * 2) < p ? color : OFF;
        } else if ((d > rO && d <= rO + 1.05) || (d < rI && d >= rI - 1.05)) f = OUT;
        if (run && run.f === f) run.w++;
        else { flush(); if (f) run = { x, w: 1, f }; }
      }
      flush();
    }
    // 点亮部分加一圈内侧高光，像素游戏里的立体感
    let hi = '';
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const dx = x + .5 - c, dy = y + .5 - c, d = Math.hypot(dx, dy);
      if (d >= rO - 1 && d <= rO) {
        let a = Math.atan2(dx, -dy); if (a < 0) a += Math.PI * 2;
        if (a / (Math.PI * 2) < p && dy < 0) hi += `<rect x="${x * cell}" y="${y * cell}" width="${cell}" height="${cell}" fill="${HI}"/>`;
      }
    }
    const off = (size - N * cell) / 2;
    return `<div class="ring fm-ring" style="width:${size}px;height:${size}px" role="img" aria-label="${esc(caption)} ${Math.round(pct)}%">
      <svg width="${size}" height="${size}" viewBox="${-off} ${-off} ${size} ${size}">${rects}${hi}</svg>
      <div class="center"><div class="pct" style="font-size:${Math.round(size * 0.22)}px">${Math.round(pct)}<small>%</small></div>
      <div class="cap">${esc(caption)}</div></div></div>`;
  },

  // 作物柱：茎秆 + 交替的叶子 + 顶部果实（颜色 = 平台色）
  bar({ x, base, h, bw, color }) {
    if (h < 0.5) return '';
    const u = 3, snap = v => Math.round(v / u) * u;
    const sw = Math.max(u, snap(bw * 0.3)), sx = x + (bw - sw) / 2;
    const head = Math.min(snap(h), Math.max(u * 2, snap(bw * 0.7)));
    const top = base - snap(h);
    let out = `<rect x="${sx}" y="${top + head}" width="${sw}" height="${Math.max(0, base - top - head)}" fill="#5c9e31"/>
      <rect x="${sx}" y="${top + head}" width="${u}" height="${Math.max(0, base - top - head)}" fill="#3f7a1f"/>`;
    for (let yy = base - u * 4, k = 0; yy > top + head + u; yy -= u * 4, k++) {
      out += `<rect x="${k % 2 ? sx + sw : sx - u * 2}" y="${yy}" width="${u * 2}" height="${u}" fill="#7cc43f"/>`;
    }
    out += `<rect x="${x}" y="${top}" width="${bw}" height="${head}" fill="${color}"/>
      <rect x="${x}" y="${top}" width="${bw}" height="${u}" fill="rgba(255,255,255,.35)"/>
      <rect x="${x}" y="${top + head - u}" width="${bw}" height="${u}" fill="rgba(0,0,0,.25)"/>`;
    return out;
  },
};

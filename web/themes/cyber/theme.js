// 2077 主题特效。由 app.js 在选中主题时 import，切走时调用 unmount 清理干净。
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
let cleanups = [];
const later = fn => cleanups.push(fn);
function listen(target, ev, fn) { target.addEventListener(ev, fn); later(() => target.removeEventListener(ev, fn)); }
function every(ms, fn) { const id = setInterval(fn, ms); later(() => clearInterval(id)); }
function el(tag, cls, html = '') { const e = document.createElement(tag); e.className = cls; e.innerHTML = html; return e; }
const pages = () => [...document.querySelectorAll('.page')];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
let currentPage = 0;

// ---------- 开机画面 ----------
function boot() {
  const lines = [
    ['> 建立神经链接', 'OK'], ['> 同步 token 遥测数据', 'OK'], ['> CLAUDE 通道', 'ONLINE'], ['> ANTIGRAVITY 通道', 'ONLINE'], ['> 载入 HUD', ''],
  ];
  const box = el('div', 'cy-boot', lines.map(([t, ok]) => `<div class="ln">${t}${ok ? ` ..... <span class="ok">${ok}</span>` : ''}</div>`).join('') + '<div class="bar"><i></i></div>');
  document.body.appendChild(box);
  later(() => box.remove());
  const lns = box.querySelectorAll('.ln');
  lns.forEach((ln, i) => setTimeout(() => ln.classList.add('on'), 120 + i * 170));
  requestAnimationFrame(() => { box.querySelector('.bar i').style.width = '100%'; });
  setTimeout(() => box.classList.add('done'), 1350);
  setTimeout(() => box.remove(), 1750);
}

// ---------- 背景数据雨 ----------
function rain() {
  const cv = el('canvas', 'cy-rain');
  document.querySelector('.glow').after(cv);
  later(() => cv.remove());
  const ctx = cv.getContext('2d');
  const CH = '0123456789ABCDEF<>/#*=+';
  const STEP = 18;
  let cols = [], W = 0, H = 0, timer = 0;
  const size = () => {
    W = cv.width = innerWidth; H = cv.height = innerHeight;
    cols = Array.from({ length: Math.ceil(W / STEP) }, () => ({ y: Math.random() * H, v: 6 + Math.random() * 14, on: Math.random() < .35 }));
  };
  size(); listen(window, 'resize', size);
  // 用定时器而不是 requestAnimationFrame：后者在 120Hz 屏上每秒唤醒 120 次，24 小时常亮很费电
  const frame = () => {
    timer = setTimeout(frame, 80); // 约 12 帧
    if (document.hidden || document.documentElement.dataset.dim) return; // 后台或夜间调暗时不画
    ctx.fillStyle = 'rgba(7,7,13,.18)';
    ctx.fillRect(0, 0, W, H);
    ctx.font = '12px ui-monospace, Consolas, monospace';
    cols.forEach((c, i) => {
      if (!c.on) { if (Math.random() < .002) c.on = true; return; }
      const x = i * STEP;
      // 越靠右越亮，让左侧时钟区域保持干净
      const a = .15 + .6 * (x / W);
      ctx.fillStyle = Math.random() < .06 ? `rgba(252,238,10,${a})` : `rgba(0,240,255,${a})`;
      ctx.fillText(CH[(Math.random() * CH.length) | 0], x, c.y);
      c.y += c.v;
      if (c.y > H + 20) { c.y = -20; c.on = Math.random() < .5; }
    });
  };
  frame();
  later(() => clearTimeout(timer));
}

// ---------- 数值变化：解码闪烁 ----------
const prev = new Map();
const GLYPH = '0123456789#%$&@';
function decode(node) {
  if (node.dataset.cyBusy) return;
  node.dataset.cyBusy = '1';
  const texts = [];
  const walk = n => n.nodeType === 3 ? texts.push([n, n.textContent]) : n.childNodes.forEach(walk);
  walk(node);
  node.classList.add('cy-decode');
  let k = 0;
  const id = setInterval(() => {
    if (++k > 9) {
      clearInterval(id);
      texts.forEach(([n, t]) => { n.textContent = t; });
      node.classList.remove('cy-decode');
      delete node.dataset.cyBusy;
      return;
    }
    texts.forEach(([n, t]) => {
      n.textContent = [...t].map((ch, j) => /[0-9.]/.test(ch) && j >= k * t.length / 9 ? GLYPH[(Math.random() * GLYPH.length) | 0] : ch).join('');
    });
  }, 45);
}
function onRender() {
  const seen = new Map();
  document.querySelectorAll('.page .pct, .page .bignum, .page .kv .v').forEach(n => {
    const host = n.closest('[id]')?.id || 'x';
    const i = seen.get(host) || 0; seen.set(host, i + 1);
    const key = `${host}:${i}`, text = n.textContent;
    if (prev.has(key) && prev.get(key) !== text && !reduced) decode(n);
    prev.set(key, text);
  });
  // 卡片依次进场用的序号
  pages().forEach(p => p.querySelectorAll('.card').forEach((c, i) => c.style.setProperty('--i', i)));
}

// ---------- 翻页进场 + 随机故障 ----------
function enterPage(i) {
  currentPage = i;
  const p = pages()[i];
  if (!p || reduced) return;
  p.classList.remove('cy-enter'); void p.offsetWidth; p.classList.add('cy-enter');
  setTimeout(() => p.classList.remove('cy-enter'), 1300);
}
function glitch() {
  const p = pages()[currentPage];
  if (!p || document.hidden || reduced) return;
  p.classList.add('cy-glitch');
  setTimeout(() => p.classList.remove('cy-glitch'), 340);
}

// 时钟换分钟时解码一次
function watchClock() {
  const clock = document.getElementById('clock');
  let last = clock.textContent;
  const mo = new MutationObserver(() => {
    if (clock.dataset.cyBusy || clock.textContent === last) return;
    last = clock.textContent;
    if (!reduced) decode(clock);
  });
  mo.observe(clock, { childList: true, characterData: true, subtree: true });
  later(() => mo.disconnect());
}

export default {
  mount() {
    if (!reduced) { boot(); rain(); }
    listen(document, 'aid:render', onRender);
    listen(document, 'aid:page', e => enterPage(e.detail));
    every(9000, () => { if (Math.random() < .7) glitch(); });
    watchClock();
  },
  unmount() {
    cleanups.forEach(fn => fn()); cleanups = [];
    prev.clear();
    pages().forEach(p => p.classList.remove('cy-enter', 'cy-glitch'));
  },

  // 分段圆环：48 格，点亮的格子发光；内外两圈虚线慢慢反向旋转
  ring(pct, color, size, caption) {
    const p = Math.max(0, Math.min(100, pct));
    const c = size / 2, rOut = c - 12, rIn = rOut - size * 0.09, N = 48;
    const segW = (2 * Math.PI * ((rIn + rOut) / 2) / N) * 0.62;
    let segs = '';
    for (let k = 0; k < N; k++) {
      const a = (k / N) * 2 * Math.PI - Math.PI / 2 + Math.PI / N;
      const cos = Math.cos(a), sin = Math.sin(a);
      const on = k < Math.round((p / 100) * N);
      segs += `<line x1="${c + rIn * cos}" y1="${c + rIn * sin}" x2="${c + rOut * cos}" y2="${c + rOut * sin}" stroke-width="${segW}"
        ${on ? `class="seg-on" stroke="${color}"` : 'class="seg-off" stroke="rgba(0,240,255,.13)"'}/>`;
    }
    let ticks = '';
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * 2 * Math.PI - Math.PI / 2, cos = Math.cos(a), sin = Math.sin(a);
      ticks += `<line class="tick" x1="${c + (rOut + 4) * cos}" y1="${c + (rOut + 4) * sin}" x2="${c + (rOut + 9) * cos}" y2="${c + (rOut + 9) * sin}" stroke-width="${k % 3 ? 1 : 2}"/>`;
    }
    return `<div class="ring cy-ring" style="width:${size}px;height:${size}px" role="img" aria-label="${esc(caption)} ${Math.round(pct)}%">
      <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
        <circle class="spin-ring" cx="${c}" cy="${c}" r="${rIn - 7}" fill="none" stroke="rgba(0,240,255,.35)" stroke-width="1" stroke-dasharray="2 5"/>
        <circle class="spin-ring rev" cx="${c}" cy="${c}" r="${rOut + 11}" fill="none" stroke="rgba(252,238,10,.4)" stroke-width="1.5" stroke-dasharray="40 18 6 18"/>
        ${ticks}${segs}
      </svg>
      <div class="center"><div class="pct" style="font-size:${size * 0.27}px">${Math.round(pct)}<small>%</small></div>
      <div class="cap">${esc(caption)}</div></div></div>`;
  },

  // LED 柱：每格 4px，越往上越亮，顶格发光
  bar({ x, base, h, bw, color }) {
    const n = h < 0.5 ? 0 : Math.max(1, Math.round(h / 6));
    let out = '';
    for (let k = 0; k < n; k++) {
      const top = k === n - 1;
      out += `<rect x="${x}" y="${base - (k + 1) * 6 + 2}" width="${bw}" height="4" fill="${color}" opacity="${top ? 1 : (0.3 + 0.55 * (k + 1) / n).toFixed(2)}"${top ? ' class="cap" style="color:' + color + '"' : ''}/>`;
    }
    return out;
  },
};

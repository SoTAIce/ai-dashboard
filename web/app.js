'use strict';
// ===== 设置与主题 =====
const SERIES = { // 已用配色校验工具验证过的色值，按深浅模式分开
  dark: { claude: '#e76624', gemini: '#338ced', codex: '#a27bf2' },
  light: { claude: '#f47230', gemini: '#257de0', codex: '#7d55d6' },
};
const THEMES = {
  night:  { name: '墨夜', mode: 'dark',  bg: '#0f1115', card: '#171a20', text: '#eef0f3', muted: '#8b929c', border: '#252932', accent: '#e76624' },
  oled:   { name: '纯黑', mode: 'dark',  bg: '#000000', card: '#0d0e10', text: '#e8e8e8', muted: '#80868e', border: '#1d1f23', accent: '#338ced' },
  forest: { name: '森林', mode: 'dark',  bg: '#0c1512', card: '#13201b', text: '#e4efe9', muted: '#8aa397', border: '#22342c', accent: '#0aac23' },
  dusk:   { name: '落日', mode: 'dark',  bg: '#18111a', card: '#221825', text: '#f3e6ef', muted: '#a8939f', border: '#3a2a38', accent: '#e24d8b' },
  paper:  { name: '纸白', mode: 'light', bg: '#f3efe8', card: '#fffdf9', text: '#1d1b18', muted: '#6f6a62', border: '#e4ded3', accent: '#f47230' },
  sea:    { name: '海盐', mode: 'light', bg: '#eaf0f6', card: '#ffffff', text: '#122030', muted: '#5a6878', border: '#d6e0ea', accent: '#257de0' },
  // 特效主题：fx 指向 web/themes/<fx>/ 下的 theme.css + theme.js，选中时才加载
  cyber:  { name: '2077', mode: 'dark', fx: 'cyber', bg: '#07070d', card: '#0d0e19', text: '#e6f6ff', muted: '#7d8ba6', border: '#262b44', accent: '#fcee0a',
            series: { claude: '#fcee0a', gemini: '#00f0ff', codex: '#d58bff' }, good: '#00ff9f', warning: '#ff9e1b', critical: '#ff003c' },
  farm:   { name: '田园', mode: 'light', fx: 'farm', bg: '#8fc6f2', card: '#f6e3b4', text: '#3d2412', muted: '#7a5634', border: '#8a4f24', accent: '#d9661c',
            series: { claude: '#d9661c', gemini: '#2f78c4', codex: '#8452a8' }, good: '#4d9a26', warning: '#c98a12', critical: '#c0392b' },
};
const STATUS_DEFAULTS = { good: '#0aac23', warning: '#fbb315', critical: '#dc3c3d' };
const DEFAULTS = {
  theme: 'night', accent: '', scale: 1,
  budgetClaude: '', budgetClaude7d: '', budgetGemini: '', budgetGemini7d: '',
  usageWin: 'h5', alertSound: true, doneSound: true, quotaAlert: true,
  wake: true, autoCycle: false, cycleSec: 20, dimNight: false, range: {},
};
// 仅在电脑端通过 #admin 或 ?admin=1 显示设置页；手机端完全隐藏设置页
const hashParams = new URLSearchParams(location.hash.slice(1));
const urlParams = new URLSearchParams(location.search);
const isAdmin = hashParams.has('admin') || urlParams.get('admin') === '1';
if (hashParams.get('admin')) {
  localStorage.setItem('aid_admin_token', hashParams.get('admin'));
}
let adminToken = localStorage.getItem('aid_admin_token') || '';
const settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('aid_settings') || '{}') };
settings.range ||= {};
let serverSettingsTs = 0, syncTimer = null;
function saveSettings(push = true) {
  localStorage.setItem('aid_settings', JSON.stringify(settings));
  if (push && isAdmin && adminToken) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(pushSettingsToServer, 250);
  }
}
async function pushSettingsToServer() {
  const el = document.getElementById('syncStatus');
  if (!adminToken) { if (el) el.textContent = '请先输入管理口令（INGEST_TOKEN）以同步到服务器。'; return; }
  try {
    const r = await fetch('api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify(settings),
    });
    if (r.status === 401) { if (el) el.textContent = '管理口令不正确，未同步（请填 .env 里的 INGEST_TOKEN）。'; return; }
    if (!r.ok) throw new Error(r.status);
    if (el) el.textContent = '✓ 设置已同步到服务器，手机端 1 秒内自动生效。';
  } catch {
    if (el) el.textContent = '同步失败，请检查网络连接。';
  }
}
function applyServerSettings(remote) {
  if (!remote || typeof remote !== 'object') return;
  if (remote.updatedAt && remote.updatedAt === serverSettingsTs) return;
  serverSettingsTs = remote.updatedAt || 1;
  let changed = false;
  for (const k of Object.keys(DEFAULTS)) {
    if (remote[k] !== undefined && settings[k] !== remote[k]) { settings[k] = remote[k]; changed = true; }
  }
  if (changed) {
    localStorage.setItem('aid_settings', JSON.stringify(settings));
    applyTheme();
    if (isAdmin) buildSettings();
    updateWake();
    tick();
  }
}

function applyTheme() {
  const t = THEMES[settings.theme] || THEMES.night;
  const s = t.series || SERIES[t.mode];
  const root = document.documentElement.style;
  for (const k of ['good', 'warning', 'critical']) root.setProperty(`--${k}`, t[k] || STATUS_DEFAULTS[k]);
  for (const k of ['bg', 'card', 'text', 'muted', 'border']) root.setProperty(`--${k}`, t[k]);
  root.setProperty('--accent', settings.accent || t.accent);
  root.setProperty('--claude', s.claude);
  root.setProperty('--gemini', s.gemini);
  root.setProperty('--codex', s.codex);
  root.setProperty('--scale', settings.scale);
  root.setProperty('--warning-ink', t.mode === 'light' ? '#8a5a00' : (t.warning || '#fbb315')); // 浅色背景上黄字需要更深
  root.setProperty('color-scheme', t.mode);
  document.querySelector('meta[name=theme-color]').content = t.bg;
  loadFx(t.fx);
}

// ===== 特效主题 =====
// 主题模块 export default { mount(), unmount(), ring?(pct, color, size, caption), bar?(b) }
// mount 后可监听 document 上的 'aid:render'（每次重绘后）和 'aid:page'（翻页，detail = 页码）。
let FX = null, fxName = '';
async function loadFx(name = '') {
  if (name === fxName) return;
  fxName = name;
  try { FX?.unmount?.(); } catch (e) { console.error(e); }
  FX = null;
  document.getElementById('fx-css')?.remove();
  document.documentElement.dataset.fx = name;
  if (!name) { render(); return; }
  const link = Object.assign(document.createElement('link'), { id: 'fx-css', rel: 'stylesheet', href: `themes/${name}/theme.css` });
  document.head.appendChild(link);
  try {
    const mod = (await import(`./themes/${name}/theme.js`)).default;
    if (fxName !== name) return; // 加载期间又换了主题
    FX = mod;
    FX.mount?.();
  } catch (e) { console.error('主题特效加载失败', e); }
  render();
  document.dispatchEvent(new CustomEvent('aid:page', { detail: current }));
}

// ===== 工具函数 =====
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmt(n) {
  if (n == null || isNaN(n)) return '—';
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 1 : 2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'K';
  return String(Math.round(n));
}
const hhmm = t => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
const mmdd = t => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}`; };
function ago(t) {
  if (!t) return '从未';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}
function dur(ms) {
  const m = Math.floor(ms / 60000);
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}
function durClock(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60), s = sec % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
function resetCountdown(ms) {
  if (!ms) return '';
  const diff = ms - Date.now();
  if (diff <= 0) return '即将重置';
  const m = Math.ceil(diff / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d >= 1) return `${d}天${h % 24 ? (h % 24) + 'h' : ''}后重置`; // 7 天窗口按天显示
  return m < 60 ? `${m}分后重置` : `${h}h${m % 60 ? (m % 60) + 'm' : ''}后重置`;
}
const toMs = v => (typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v) || null);
const NAMES = { claude: 'Claude', gemini: 'Antigravity', codex: 'Codex' };
const SOURCES = Object.keys(NAMES);
const CARD = { claude: 'Claude', gemini: 'Gemini', codex: 'Codex' }; // 页面里卡片 id 的后半截
// Codex 的数据只有 Tengen 会送来。没用 Tengen、或一周没收到过的，就不占地方
const CODEX_KEEP_MS = 7 * 24 * 3600 * 1000;
function hasSource(source) {
  if (source !== 'codex') return true;
  const at = Math.max(Number(state.limits?.codex?.receivedAt) || 0, Number(state.usage?.codex?.receivedAt) || 0);
  return serverNow() - at < CODEX_KEEP_MS || Object.values(state.sessions || {}).some(s => s.source === 'codex');
}
const vh = () => window.innerHeight;
function avatarFor(source) {
  const fx = THEMES[settings.theme]?.fx || '';
  const name = { claude: 'claude', codex: 'codex' }[source] || 'agy';
  if (fx === 'farm') return `themes/farm/${name}.png?v=2`;
  if (fx === 'cyber') return `themes/cyber/${name}.png?v=2`;
  return `avatars/${name}.png?v=2`;
}

// ===== 组件 =====
function flagFor(pct) {
  if (pct >= 95) return `<span class="flag crit">⛔ 即将用完</span>`;
  if (pct >= 80) return `<span class="flag warn">⚠ 接近上限</span>`;
  return '';
}
function ring(pct, color, size, caption) {
  if (FX?.ring) return FX.ring(pct, color, size, caption);
  const sw = Math.max(8, size * 0.075);
  const r = (size - sw) / 2, c = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(100, pct));
  return `<div class="ring" style="width:${size}px;height:${size}px" role="img" aria-label="${esc(caption)} ${Math.round(pct)}%">
    <svg width="${size}" height="${size}"><circle class="track" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="${sw}"/>
    <circle class="val" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${color}" stroke-width="${sw}" stroke-linecap="round"
      stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - p / 100)}"/></svg>
    <div class="center"><div class="pct" style="font-size:${size * 0.27}px">${Math.round(pct)}<small>%</small></div>
    <div class="cap">${esc(caption)}</div></div></div>`;
}
function linear(label, pct, right, color) {
  const p = Math.max(0, Math.min(100, pct));
  return `<div class="lin"><div class="label"><span>${esc(label)}</span><span><b class="num">${Math.round(pct)}%</b>${right ? ' · ' + esc(right) : ''}</span></div>
    <div class="track"><div class="fill" style="width:${p}%;background:${color}"></div></div></div>`;
}

// 柱状图：按容器实际像素尺寸绘制，文字不会被拉伸
const charts = new Map();
function chartSlot(id, points, color, labelFn, tickEvery) {
  charts.set(id, { points, color, labelFn, tickEvery });
  return `<div class="chart" id="${id}"></div>`;
}
function drawCharts() {
  for (const [id, cfg] of charts) {
    const el = document.getElementById(id);
    if (!el) { charts.delete(id); continue; }
    const W = el.clientWidth, H = el.clientHeight;
    if (!W || !H) continue;
    const { points, color, labelFn, tickEvery } = cfg;
    const top = 16, bottom = 20, n = points.length;
    const max = Math.max(1, ...points.map(p => p.tokens));
    const slot = W / n, gap = Math.max(2, slot * 0.28), bw = slot - gap;
    const base = H - bottom, y = v => top + (base - top) * (1 - v / max);
    let out = `<line class="grid-line" x1="0" x2="${W}" y1="${base}" y2="${base}"/>
      <line class="grid-line" x1="0" x2="${W}" y1="${top}" y2="${top}" stroke-dasharray="2 5"/>
      <text class="axis" x="${W}" y="${top - 5}" text-anchor="end">${fmt(max)}</text>`;
    points.forEach((p, i) => {
      const x = i * slot + gap / 2, h = base - y(p.tokens), r = Math.min(4, bw / 2, h);
      out += `<rect class="hit" x="${i * slot}" y="0" width="${slot}" height="${H}" data-i="${i}"/>`;
      if (FX?.bar) out += `<g class="bar">${FX.bar({ x, base, h, bw, color, i, n, top })}</g>`;
      else {
        const d = h <= 0.5 ? '' : `M${x},${base}V${base - h + r}Q${x},${base - h} ${x + r},${base - h}H${x + bw - r}Q${x + bw},${base - h} ${x + bw},${base - h + r}V${base}Z`;
        out += `<path class="bar" d="${d}" fill="${color}"/>`;
      }
      if (i % tickEvery === 0) out += `<text class="axis" x="${x + bw / 2}" y="${H - 4}" text-anchor="middle">${esc(labelFn(p.t, true))}</text>`;
    });
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="token 用量柱状图">${out}</svg>`;
    if (!el.dataset.wired) wireChart(el);
  }
}
function wireChart(el) {
  el.dataset.wired = '1';
  let tip = null;
  const clear = () => { tip?.remove(); tip = null; el.classList.remove('hovering'); el.querySelectorAll('.bar.on').forEach(b => b.classList.remove('on')); };
  const show = e => {
    const i = Number(e.target.dataset?.i);
    const cfg = charts.get(el.id);
    if (isNaN(i) || !cfg) return;
    el.querySelectorAll('.bar.on').forEach(b => b.classList.remove('on'));
    e.target.nextElementSibling?.classList.add('on');
    el.classList.add('hovering');
    tip ||= el.appendChild(Object.assign(document.createElement('div'), { className: 'tip' }));
    tip.textContent = `${cfg.labelFn(cfg.points[i].t, false)}  ${fmt(cfg.points[i].tokens)} tokens`;
    const r = e.target.getBoundingClientRect(), cr = el.getBoundingClientRect();
    tip.style.left = `${Math.min(cr.width - 70, Math.max(70, r.left - cr.left + r.width / 2))}px`;
  };
  el.addEventListener('pointerover', show);
  el.addEventListener('pointerdown', show);
  el.addEventListener('pointerleave', clear);
}
const hourLabel = (t, short) => short ? `${new Date(t).getHours()}时` : `${hhmm(t)} 起`;
const dayLabel = (t, short) => short ? mmdd(t) : new Date(t).toLocaleDateString(undefined, { month: 'long', day: 'numeric', weekday: 'short' });

// ===== 额度 =====
function makeRow(label, pct, resetText, estimated) {
  const used = Math.max(0, Math.min(100, Math.round(pct)));
  const left = Math.max(0, 100 - used);
  return { label: estimated ? `${label}（估算）` : label, pct: used, left, right: `剩 ${left}%${resetText ? ' · ' + resetText : ''}` };
}
function quota(source) {
  const u = state.usage?.[source];
  const rl = state.limits?.[source]?.rate_limits;
  let h5 = null, d7 = null;
  // 窗口已过重置时间但还没收到新数据时，按已重置（用量 0）显示
  const pctOf = w => (toMs(w.resets_at) && toMs(w.resets_at) <= Date.now() ? 0 : w.used_percentage);
  const tag = w => (w.label ? ` · ${String(w.label).replace(/^Claude and GPT models$/i, 'Claude/GPT').replace(/^Gemini Models$/i, 'Gemini')}` : '');
  if (rl?.five_hour?.used_percentage != null) {
    const r = toMs(rl.five_hour.resets_at);
    h5 = makeRow('5 小时额度' + tag(rl.five_hour), pctOf(rl.five_hour), resetCountdown(r), false);
    h5.resetsAt = r; h5.official = true;
  } else if (u) {
    const bud = Number(settings[`budget${CARD[source]}`]); // Codex 没有估算值，只显示官方额度
    if (bud > 0) {
      const b = source === 'claude' ? u.block : null;
      const val = b?.tokens ?? u.windows.h5.tokens ?? 0;
      h5 = makeRow('5 小时', val / bud * 100, b ? resetCountdown(b.end) : '', true);
      h5.resetsAt = b?.end;
    }
  }
  if (rl?.seven_day?.used_percentage != null) {
    const r = toMs(rl.seven_day.resets_at);
    d7 = makeRow('7 天额度' + tag(rl.seven_day), pctOf(rl.seven_day), resetCountdown(r), false);
    d7.resetsAt = r; d7.official = true;
  } else if (u) {
    const bud7 = Number(settings[`budget${CARD[source]}7d`]);
    if (bud7 > 0) d7 = makeRow('7 天', (u.windows.d7.tokens || 0) / bud7 * 100, '', true);
  }
  if (h5) h5.win = 'five_hour';
  if (d7) d7.win = 'seven_day';
  return { u, h5, d7, color: `var(--${source})` };
}

// ===== 每个数据来源自己的新鲜度：额度卡片各按各的 receivedAt 判断 =====
// 电脑照常上报、但某个来源读取失败（令牌过期、接口变了）时，整页横幅不会出现，所以每张卡片要自己报。
const LIMITS_STALE_MS = 25 * 60 * 1000; // Claude 和 Codex 的额度每 10 分钟读一次，连续错过 2 次才算过期
const howToFix = source => (source === 'codex' ? '打开电脑上的 Tengen 就会继续更新' : '在电脑上运行 node agent.mjs doctor 查看');
function sourceHealth(source) {
  const lim = state.limits?.[source];
  const rl = lim?.rate_limits;
  const official = rl?.five_hour?.used_percentage != null || rl?.seven_day?.used_percentage != null;
  // 官方额度看 limits.receivedAt；只有估算值时看用量统计的 receivedAt
  const dataAt = official ? lim?.receivedAt : state.usage?.[source]?.receivedAt;
  const now = Date.now() + serverOffset;
  const age = dataAt ? Math.max(0, now - dataAt) : null;
  const err = lim?.error || null;
  const lastOk = Math.max(Number(lim?.receivedAt) || 0, Number(err?.lastOkAt) || 0) || null;
  return { err, age, lastOk, stale: age != null && age > LIMITS_STALE_MS };
}
function sourceProblem(source) {
  const h = sourceHealth(source);
  if (h.err) return { ...h, text: `${NAMES[source]} 额度读取失败：${h.err.hint}` };
  // Tengen 关着时 Codex 当然不更新，不算故障：卡片变灰就够了，不占横幅
  if (h.stale && source !== 'codex') return { ...h, text: `${NAMES[source]} 额度已 ${dur(h.age)}没更新，${howToFix(source)}` };
  return null;
}
function healthHtml(source) {
  const h = sourceHealth(source);
  if (!h.err && !h.stale) return '';
  const msg = h.err ? `读取失败：${h.err.hint}` : `额度没在更新，${howToFix(source)}`;
  const when = h.lastOk ? `数字停在 ${ago(h.lastOk - serverOffset)}` : '还没读到过额度';
  return `<div class="src-health${h.err ? ' err' : ''}" title="${esc(msg)}"><span class="sh-msg">⚠ ${esc(msg)}</span><span class="sh-when">${esc(when)}</span></div>`;
}
const sourceOk = source => { const h = sourceHealth(source); return !h.err && !h.stale; };

// ===== 用完预测：按服务器记下的最近额度样本算速度 =====
// 只对官方额度做（估算值没有历史）；数据过期或读取出错时不预测，免得拿旧速度吓人。
function forecastFor(source, row) {
  if (!row?.official || !sourceOk(source)) return null;
  const samples = state.limits?.[source]?.history?.[row.win]?.samples;
  return AidQuota.forecast(samples, { win: row.win, now: Date.now() + serverOffset, pct: row.pct, resetsAt: row.resetsAt });
}
function forecastHtml(f, { showIdle = false } = {}) {
  if (!f) return '';
  if (f.kind === 'idle') return showIdle ? `<div class="forecast idle">最近没有消耗额度</div>` : '';
  const warn = f.kind === 'out';
  return `<div class="forecast ${warn ? 'out' : 'safe'}">${warn ? '⏱ ' : ''}${esc(AidQuota.forecastText(f))}</div>`;
}

// ===== 渲染 =====
let state = {};

// 没有数据的来源不显示卡片；多出一张时，横屏的列数跟着变
function hide(el, source) {
  const on = hasSource(source);
  el.hidden = !on;
  if (source === 'codex') el.parentElement.classList.toggle('three', on);
  return on;
}
function renderOverviewProvider(source) {
  const { u, h5, d7, color } = quota(source);
  const el = document.getElementById('ov' + CARD[source]);
  if (!hide(el, source)) return;
  const mySess = visibleSessions().find(s => s.source === source);
  const stKey = mySess?.status || '';
  const avCls = stKey === 'running' ? 'busy' : stKey === 'attention' ? 'attention' : stKey === 'done' ? 'done' : '';
  const statusText = stKey === 'attention' ? '⚠ 需确认' : stKey === 'running' ? '工作中' : stKey === 'done' ? '✓ 刚完成' : '空闲';
  const rl = state.limits?.[source]?.rate_limits;
  const reset5 = resetCountdown(toMs(rl?.five_hour?.resets_at) || (source === 'claude' ? u?.block?.end : null));
  const reset7 = resetCountdown(d7?.resetsAt);
  const chips = [
    h5 ? `<span class="q-chip" style="--c:${color}">5h 剩 ${h5.left}%${reset5 ? ' · ' + reset5 : ''}</span>` : '',
    d7 ? `<span class="q-chip" style="--c:${color}">7d 剩 ${d7.left}%${reset7 ? ' · ' + reset7 : ''}</span>` : '',
  ].filter(Boolean).join('');
  // 总览只在「重置前会用完」时提一句，哪个窗口先用完就说哪个
  const outs = [h5, d7].map(r => r && { r, f: forecastFor(source, r) }).filter(x => x?.f?.kind === 'out').sort((a, b) => a.f.etaMs - b.f.etaMs);
  const ovForecast = outs.length
    ? `<div class="forecast out">⏱ ${outs[0].r.win === 'seven_day' ? '7d' : '5h'} ${esc(AidQuota.forecastText(outs[0].f))}</div>` : '';
  const footHtml = (h5 || d7)
    ? `<div class="kv"><div class="v">${u?.windows?.today?.msgs ?? '—'}</div><div class="k">今日对话</div></div>
       <div class="kv"><div class="v">${u?.windows?.h5?.msgs ?? '—'}</div><div class="k">近 5h 轮次</div></div>`
    : `<div class="kv"><div class="v">${u?.windows?.today?.msgs ?? '—'}</div><div class="k">今日轮次</div></div>
       <div class="kv"><div class="v">${u?.windows?.h5?.msgs ?? '—'}</div><div class="k">近 5h 活跃</div></div>`;
  el.style.setProperty('--c', color);
  el.classList.toggle('src-stale', sourceHealth(source).stale);
  el.innerHTML = `<div class="head"><i class="swatch" style="background:${color}"></i><span class="name">${NAMES[source]}</span>
      <span class="sub">${statusText}</span></div>
    <div class="avatar-stage">
      <div class="avatar-frame ${avCls}" style="--c:${color}">
        <img src="${avatarFor(source)}" alt="${NAMES[source]}">
      </div>
    </div>
    ${chips ? `<div class="ov-quota-row">${chips}</div>` : (reset5 ? `<div class="muted small" style="margin-bottom:4px">${esc(reset5)}</div>` : '')}
    ${ovForecast}
    ${healthHtml(source)}
    <div class="foot">${footHtml}</div>`;
}

function renderUsageProvider(source) {
  const el = document.getElementById('us' + CARD[source]);
  if (!hide(el, source)) return;
  const { u, h5, d7, color } = quota(source);
  const win = settings.usageWin === 'd7' ? 'd7' : 'h5';
  const row = win === 'd7' ? d7 : h5;
  el.style.setProperty('--c', color);
  el.classList.toggle('src-stale', sourceHealth(source).stale);
  if (!u && !row) {
    el.innerHTML = `<div class="empty-state"><div><div class="eyebrow">${NAMES[source]}</div>
      还没有收到用量数据${healthHtml(source)}</div></div>`;
    return;
  }
  const w = u?.windows || { h5: { tokens: 0, msgs: 0 }, today: { tokens: 0, msgs: 0 }, d7: { tokens: 0, msgs: 0 } };
  const narrow = hasSource('codex') && window.innerWidth > window.innerHeight; // 横屏三张并排，圆环小一点
  const size = Math.round(Math.min(vh() * 0.25, narrow ? 72 : 96));
  const rl = state.limits?.[source]?.rate_limits;
  const resetText = win === 'd7'
    ? (toMs(rl?.seven_day?.resets_at) ? mmdd(toMs(rl.seven_day.resets_at)) + ' 重置' : '')
    : resetCountdown(toMs(rl?.five_hour?.resets_at) || (source === 'claude' ? u?.block?.end : null));
  const gaugeHtml = row ? ring(row.pct, color, size, win === 'd7' ? '7天已用' : '5h已用') : '';
  const remainHtml = row
    ? `<div class="us-remain"><span class="bignum">剩 ${row.left}%</span>${resetText ? `<span class="muted small">${esc(resetText)}</span>` : ''}${flagFor(row.pct)}</div>`
    : `<div class="us-remain"><span class="bignum">${win === 'd7' ? w.d7.msgs : w.h5.msgs} <small>轮</small></span><span class="muted small">${win === 'd7' ? '近 7 天' : '近 5 小时'}</span></div>`;
  const chart = u ? (win === 'd7'
    ? chartSlot(`ch-${source}`, u.daily, color, dayLabel, 1)
    : chartSlot(`ch-${source}`, u.hourly, color, hourLabel, 4)) : '<div class="muted small" style="margin:auto">暂无趋势图</div>';
  el.innerHTML = `
    <div class="us-hero">
      ${gaugeHtml}
      <div class="us-info">
        <div class="us-head">
          <div class="us-av" style="--c:${color}"><img src="${avatarFor(source)}" alt="${NAMES[source]}"></div>
          <span class="name">${NAMES[source]}</span>
          ${u?.models?.[0] ? `<span class="us-model">${esc(u.models[0].model)}</span>` : ''}
        </div>
        ${remainHtml}
        ${forecastHtml(forecastFor(source, row), { showIdle: true })}
        ${healthHtml(source)}
        <div class="us-inline">
          <span>今日 <b>${w.today.msgs} 轮</b></span>
          <span>5h <b>${fmt(w.h5.tokens)}</b></span>
          <span>7d <b>${fmt(w.d7.tokens)}</b></span>
        </div>
      </div>
    </div>
    <div class="us-chart-wrap">${chart}</div>`;
}

function renderUsagePage() {
  $('#usageWin')?.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.w === (settings.usageWin || 'h5')));
  SOURCES.forEach(renderUsageProvider);
  renderTrend();
}
$('#usageWin')?.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  settings.usageWin = b.dataset.w; saveSettings(true); render();
});

// ===== 额度走势：最近 30 天每天最高用到多少 =====
// 数据量比实时状态大得多，单独从只读接口拿：有新额度、换了一天，或满 10 分钟时才重新读。
let trend = null, trendErr = '', trendOkAt = 0, trendTried = 0, trendSeen = '', trendBusy = false;
async function fetchTrend() {
  if (!token) throw new Error('还没有填查看口令');
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 15_000);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; // 一天从几点开始，按看的人的时区
  try {
    let r;
    try { r = await fetch(`api/quota-trend?tz=${encodeURIComponent(tz)}&token=${encodeURIComponent(token)}`, { signal: ac.signal }); }
    catch { throw new Error(AidTrend.failText()); }
    if (!r.ok) throw new Error(AidTrend.failText(r.status));
    const data = await r.json().catch(() => null);
    if (!Array.isArray(data?.days) || !data.days.length) throw new Error('服务器返回的内容不对');
    return data;
  } finally { clearTimeout(timer); }
}
function setTrend(data) { trend = data; trendErr = ''; trendOkAt = Date.now(); }
async function loadTrend(force = false) {
  const now = Date.now();
  if (trendBusy || !token || (!force && now - trendTried < 20_000)) return;
  const seen = SOURCES.map(s => state.limits?.[s]?.receivedAt || 0).join() + new Date().toDateString();
  if (!force && trend && !trendErr && seen === trendSeen && now - trendTried < 10 * 60_000) return;
  trendBusy = true; trendTried = now; trendSeen = seen;
  try { setTrend(await fetchTrend()); } catch (e) { trendErr = e.message; }
  trendBusy = false;
  renderTrend(); drawTrend();
}
const trendSources = () => SOURCES.filter(s => hasSource(s) || AidTrend.hasData(trend, s));

let trendDrawn = '';
function renderTrend() {
  loadTrend();
  const el = $('#trend'), note = $('#trendNote');
  if (!el) return;
  const list = trendSources(), first = trend && AidTrend.firstDate(trend, list);
  // 内容没变就不重画，免得每次推送都把点开的数字提示冲掉
  const sig = [trendOkAt, trendErr, trendBusy && !trend, list].join('|');
  if (sig === trendDrawn) return;
  trendDrawn = sig;
  el.classList.toggle('is-msg', !first);
  if (!trend) {
    note.innerHTML = '';
    el.innerHTML = trendErr
      ? `<div class="trend-msg"><b>⚠ 走势读取失败</b><span>${esc(trendErr)}</span><button class="ghost" id="trendRetry">重试</button></div>`
      : `<div class="trend-msg"><span>${token ? '正在读取走势…' : '填好查看口令后显示'}</span></div>`;
    return;
  }
  const stale = trendErr ? `<span class="tn-err">⚠ 更新失败：${esc(trendErr)}，图停在 ${hhmm(trendOkAt)}</span>` : '';
  if (!first) {
    note.innerHTML = stale;
    el.innerHTML = '<div class="trend-msg"><b>从今天开始记录</b><span>收到额度后，这里显示每天最高用到多少，保留 30 天</span></div>';
    return;
  }
  const { short, NEAR, levelOf } = AidTrend;
  note.innerHTML = stale || (first > trend.days[0].date ? `<span>${short(first)} 开始记录</span>` : '')
    + `<span class="tn-key"><i class="k-near"></i>到过 ${NEAR}%</span><span class="tn-key"><i class="k-near k-full"></i>到过 ${AidTrend.FULL}%</span><span class="tn-key"><i class="k-none"></i>没有记录</span>`;
  const num = (label, v) => `<span class="tr-num ${levelOf(v)}"><small>${label}</small><b>${v == null ? '—' : v + '%'}</b></span>`;
  el.innerHTML = list.map(s => {
    const m = AidTrend.summary(trend, s);
    const info = m
      ? `<div class="tr-nums">${num('5h', m.last.five_hour)}${num('7d', m.last.seven_day)}</div>
         <div class="tr-top">最高 ${m.top.win === 'five_hour' ? '5h' : '7d'} ${m.top.pct}%（${short(m.top.date)}）</div>`
      : '<div class="tr-top">还没有记录</div>';
    return `<div class="tr-row" style="--c:var(--${s})">
      <div class="tr-info"><div class="tr-name"><i class="swatch" style="background:var(--c)"></i><span class="name">${NAMES[s]}</span>
        ${m ? `<span class="tr-when">${m.last.isToday ? '今天' : short(m.last.date)}最高</span>` : ''}</div>${info}</div>
      <div class="chart tr-plot" data-src="${s}"></div></div>`;
  }).join('') + `<div class="tr-row tr-foot"><div class="tr-key"><span><i class="k-h5"></i>5 小时</span><span><i class="k-d7"></i>7 天</span></div>
    <div class="chart tr-axis"></div></div>`;
}
// 柱 = 当天 5 小时额度最高，线 = 当天 7 天额度最高，同一把 0–100% 的尺。到过 80% 的日子整列垫底色、顶上加标记。
const TREND_GUTTER = 30; // 左边写刻度
function drawTrend() {
  const el = $('#trend');
  if (!trend || !el || el.classList.contains('is-msg')) return;
  const list = trendSources(), days = AidTrend.visibleDays(trend, list), n = days.length;
  const first = AidTrend.firstDate(trend, list);
  const xOf = W => { const slot = (W - TREND_GUTTER) / n; return { slot, mid: i => TREND_GUTTER + (i + .5) * slot }; };
  el.querySelectorAll('.tr-plot').forEach(box => {
    const W = box.clientWidth, H = box.clientHeight, size = `${W}x${H}/${settings.theme}`;
    if (!W || !H || box.dataset.size === size) return;
    box.dataset.size = size;
    const src = box.dataset.src, { slot, mid } = xOf(W);
    const top = 10, base = H - 7, // 底下留够：7 天额度是 0% 时，线和圆点的下半截也要画得出来
       y = v => top + (base - top) * (1 - v / 100);
    const bw = Math.min(34, Math.max(3, slot * .62)), round = FX || THEMES[settings.theme]?.fx ? 0 : 3;
    const line = (v, cls) => `<line class="${cls}" x1="${TREND_GUTTER}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/>`;
    let back = '', bars = '', hits = '';
    days.forEach((d, i) => {
      const c = d[src], x = mid(i) - bw / 2, lv = AidTrend.levelOf(AidTrend.peak(c));
      if (lv) back += `<g class="tr-near ${lv}"><rect class="wash" x="${mid(i) - slot / 2}" y="0" width="${slot}" height="${base}"/><rect x="${mid(i) - slot / 2 + 1}" y="0" width="${slot - 2}" height="5"/></g>`;
      if (c.five_hour != null) {
        const h = Math.max(2, base - y(c.five_hour)), r = Math.min(round, h, bw / 2), t = base - h;
        bars += `<path class="tr-bar" d="M${x},${base}V${t + r}Q${x},${t} ${x + r},${t}H${x + bw - r}Q${x + bw},${t} ${x + bw},${t + r}V${base}Z"/>`;
      }
      if (!AidTrend.has(c) && d.date > first) bars += `<circle class="tr-none" cx="${mid(i)}" cy="${base - 6}" r="1.8"/>`;
      hits += `<rect class="hit" x="${mid(i) - slot / 2}" y="0" width="${slot}" height="${H}" data-i="${i}"/>`;
    });
    const segs = AidTrend.segments(days, src, 'seven_day');
    // 前后都空缺、连不成线的那天，画一段比柱子宽的横线，和图例里的一样
    const tick = Math.min(slot, bw + 12) / 2;
    const path = segs.map(s => (s.length > 1 ? 'M' + s.map(([i, v]) => `${mid(i)},${y(v)}`).join('L') : `M${mid(s[0][0]) - tick},${y(s[0][1])}h${tick * 2}`)).join('');
    // 天数少时每天加圆点
    const dots = segs.flatMap(s => (s.length > 1 && n <= 10 ? s : [])).map(([i, v]) => `<circle class="tr-dot" cx="${mid(i)}" cy="${y(v)}" r="4.5"/>`).join('');
    const label = (v, dy) => `<text class="axis" x="${TREND_GUTTER - 6}" y="${y(v) + dy}" text-anchor="end">${v}</text>`;
    const m = AidTrend.summary(trend, src);
    const aria = m ? `${NAMES[src]} 最近 ${n} 天额度走势，最高 ${m.top.pct}%，在 ${AidTrend.short(m.top.date)}` : `${NAMES[src]} 还没有记录`;
    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(aria)}">${back}${line(100, 'grid-line')}${line(0, 'grid-line')}
      ${label(100, 4)}${label(0, 0)}${bars}${line(AidTrend.NEAR, 'tr-limit')}${H >= 56 ? label(AidTrend.NEAR, 6) : ''}
      <path class="tr-halo" d="${path}"/><path class="tr-line" d="${path}"/>${dots}${hits}</svg>`;
  });
  const ax = el.querySelector('.tr-axis'), W = ax?.clientWidth;
  if (!W || ax.dataset.size === String(W)) return;
  ax.dataset.size = String(W);
  const { slot, mid } = xOf(W), step = Math.max(1, Math.ceil(46 / slot));
  ax.innerHTML = `<svg viewBox="0 0 ${W} 16">` + days.map((d, i) => ((n - 1 - i) % step ? ''
    : `<text class="axis" x="${Math.min(mid(i), W - 13)}" y="12" text-anchor="middle">${i === n - 1 ? '今天' : AidTrend.short(d.date)}</text>`)).join('') + '</svg>';
}
// 点一下（或鼠标移过）某天，显示那天的准确数字
let trendTipTimer = null;
function showTrendTip(e) {
  const i = Number(e.target.dataset?.i), box = e.target.closest?.('.tr-plot');
  if (!box || isNaN(i)) return;
  hideTrendTip();
  const list = trendSources(), d = AidTrend.visibleDays(trend, list)[i], c = d[box.dataset.src];
  const day = new Date(d.date + 'T12:00').toLocaleDateString(undefined, { month: 'long', day: 'numeric', weekday: 'short' });
  const tip = box.appendChild(Object.assign(document.createElement('div'), { className: 'tip' }));
  const v = x => (x == null ? '没有记录' : x + '%');
  tip.textContent = AidTrend.has(c) ? `${day}  5 小时 ${v(c.five_hour)} · 7 天 ${v(c.seven_day)}` : `${day}  没有记录`;
  const r = e.target.getBoundingClientRect(), br = box.getBoundingClientRect(), half = tip.offsetWidth / 2;
  tip.style.left = `${Math.max(half, Math.min(br.width - half, r.left - br.left + r.width / 2))}px`;
  if (e.pointerType !== 'mouse') trendTipTimer = setTimeout(hideTrendTip, 4000);
}
function hideTrendTip() { clearTimeout(trendTipTimer); document.querySelectorAll('.tr-plot .tip').forEach(t => t.remove()); }
$('#trend')?.addEventListener('pointerover', showTrendTip);
$('#trend')?.addEventListener('pointerdown', showTrendTip);
$('#trend')?.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') hideTrendTip(); });
$('#trend')?.addEventListener('click', e => { if (e.target.id === 'trendRetry') loadTrend(true); });
if (window.ResizeObserver && $('#trend')) new ResizeObserver(() => drawTrend()).observe($('#trend')); // 横幅出现、切换视图时高度会变

// 横着的手机一屏只放一块，记住上次看的是哪块；其他屏幕两块都显示（见 style.css）
const oneViewMedia = matchMedia('(orientation: landscape) and (max-height: 640px)');
function setUsageView(v, remember = true) {
  $('.usage-page').dataset.view = v;
  document.querySelectorAll('.usage-tabs button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  if (remember) localStorage.setItem('aid_usage_view', v);
}
setUsageView(localStorage.getItem('aid_usage_view') === 'recap' ? 'recap' : 'trend', false);
document.querySelectorAll('.usage-tabs').forEach(t => t.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  setUsageView(b.dataset.v); render();
}));

// 导出 CSV：重新读一次，并用同一份数据更新图，两边的数字才对得上
async function exportCsv() {
  const btn = $('#exportCsv'), msg = $('#exportMsg');
  const say = (text, kind = '') => { msg.textContent = text; msg.className = 'export-msg ' + kind; msg.hidden = false; };
  btn.disabled = true; say('正在读取…');
  try {
    const data = await fetchTrend();
    setTrend(data); render();
    if (!AidTrend.firstDate(data, SOURCES)) { say('还没有记录，没有可以导出的内容。收到额度后再来导出。', 'warn'); return; }
    const url = URL.createObjectURL(new Blob([AidTrend.toCsv(data, SOURCES, NAMES)], { type: 'text/csv;charset=utf-8' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `额度走势_${data.today}.csv` });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    say(`✓ 已导出：额度走势_${data.today}.csv`, 'ok');
  } catch (e) { say(`⚠ 导出失败：${e.message}。`, 'bad'); }
  finally { btn.disabled = false; }
}
$('#exportCsv')?.addEventListener('click', exportCsv);

$('#ovClaude')?.addEventListener('click', () => goTo(2));
$('#ovGemini')?.addEventListener('click', () => goTo(2));
$('#ovCodex')?.addEventListener('click', () => goTo(2));

const STATUS = {
  attention: { icon: '⚠', label: '需要你处理', order: 0, c: 'var(--warning)' },
  running: { icon: '<i class="spin"></i>', label: '运行中', order: 1, c: 'var(--gemini)' },
  done: { icon: '✓', label: '已完成', order: 2, c: 'var(--good)' },
  waiting: { icon: '○', label: '待输入', order: 3, c: 'var(--muted)' },
  idle: { icon: '…', label: '空闲', order: 4, c: 'var(--muted)' },
  ended: { icon: '■', label: '已结束', order: 5, c: 'var(--muted)' },
};
const EVENT_LABEL = {
  SessionStart: '开始会话', UserPromptSubmit: '收到新指令', PreToolUse: '调用工具', PostToolUse: '工具完成',
  Notification: '需要你处理', Stop: '本轮完成', SessionEnd: '会话结束', SubagentStop: '子任务完成', PreCompact: '压缩上下文',
  BeforeAgent: '收到新指令', AfterAgent: '本轮完成', BeforeTool: '调用工具', AfterTool: '工具完成',
  PreInvocation: '思考中', PostInvocation: '处理完成',
};
// ===== Tengen 的对话：团队、检查和采用 =====
const TEAM_STATE = { working: '工作中', waiting: '等待中', needs_you: '等你处理', done: '已完成', error: '出错', stopped: '已停止', idle: '未开始' };
function teamHtml(s) {
  const g = s.tengen;
  if (!g) return '';
  const done = g.helpers.filter(h => h.state === 'done').length;
  const crew = g.helpers.map(h => `<span class="tm ${esc(h.state)}" style="--c:${srcColor(h.agent)}" title="${esc(NAMES[h.agent])}：${TEAM_STATE[h.state] || ''}"><img src="${avatarFor(h.agent)}" alt=""><span class="tm-name">${esc(h.name || NAMES[h.agent])}</span><i></i></span>`).join('');
  const facts = [
    g.total ? `<span>帮手 <b>${done}/${g.total}</b> 完成</span>` : '',
    g.check === 'running' ? '<span>正在检查…</span>' : g.check === 'passed' ? '<span class="ok">✓ 检查通过</span>' : g.check === 'failed' ? '<span class="bad">✗ 检查没通过</span>' : '',
    g.applied ? '<span class="ok">已采用</span>' : '',
    g.tokens ? `<span>${fmt(g.tokens)} tokens</span>` : '',
  ].filter(Boolean).join('');
  return crew || facts ? `<div class="team">${crew ? `<div class="crew">${crew}</div>` : ''}${facts ? `<div class="team-facts">${facts}</div>` : ''}</div>` : '';
}
const srcColor = s => `var(--${NAMES[s] ? s : 'claude'})`;

function sortedSessions() {
  return Object.values(state.sessions || {}).sort((a, b) =>
    (STATUS[a.status]?.order ?? 9) - (STATUS[b.status]?.order ?? 9) || b.updatedAt - a.updatedAt);
}

function activeSessions() {
  return sortedSessions().filter(s => ['attention', 'running'].includes(s.status));
}
// 服务器时钟下的「现在」：会话里的时间戳都是服务器时间，手机时钟不准时也不受影响
const serverNow = () => Date.now() + serverOffset;

// 待验收：本轮完成后一直显示，直到你在电脑上给这个会话发出下一条指令（服务器最多保留 12 小时），
// 或者在手机上点「已看过」。已看过的记录在本机，按完成时间区分，下一轮完成会重新出现。
const reviewed = new Map(Object.entries(JSON.parse(localStorage.getItem('aid_reviewed') || '{}')));
function markReviewed(key, doneAt) {
  reviewed.set(key, doneAt);
  const cut = serverNow() - 24 * 3600e3; // 只留一天内的记录
  for (const [k, t] of reviewed) if (t < cut) reviewed.delete(k);
  localStorage.setItem('aid_reviewed', JSON.stringify(Object.fromEntries(reviewed)));
}
const isPendingReview = s => s.status === 'done' && reviewed.get(s.key) !== (s.doneAt || s.updatedAt);
function visibleSessions() {
  return sortedSessions().filter(s => s.status === 'attention' || s.status === 'running' || isPendingReview(s));
}
// 正在执行某个命令（最后一个事件是开始调用工具），命令跑完之前不会有新事件
const isToolRunning = s => s.status === 'running' && (s.lastEvent === 'PreToolUse' || s.lastEvent === 'BeforeTool');

const chimedDone = new Map();
function playDoneTone() {
  if (!settings.doneSound) return;
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
    osc.type = 'sine'; osc.frequency.setValueAtTime(659.25, now);
    gain.gain.setValueAtTime(.001, now);
    gain.gain.exponentialRampToValueAtTime(.1, now + .02);
    gain.gain.exponentialRampToValueAtTime(.001, now + .24);
    osc.connect(gain); gain.connect(audioCtx.destination);
    osc.start(now); osc.stop(now + .26);
  } catch {}
}

// 待验收的声音：完成那一刻轻响一声（本轮 ≥15 秒才响）；10 分钟后还没看，再轻响一次提醒。
// 都不震动（手机平放在桌上震起来很吵，震动只留给「需要你确认」），夜间调暗时段不出声。
const remindedReview = new Set();
function reviewSounds(list) {
  const now = serverNow();
  let play = false; // 同时有几个会话该响时只响一声，不叠在一起
  for (const s of list) {
    if (!isPendingReview(s)) continue;
    const doneAt = s.doneAt || s.updatedAt, id = s.key + '@' + doneAt, age = now - doneAt;
    if (chimedDone.get(s.key) !== doneAt) {
      chimedDone.set(s.key, doneAt);
      // 刚打开页面时，早就完成的不补响
      if (age < 90_000 && (s.turnDurationMs || 0) >= 15_000) play = true;
    }
    if (age >= 10 * 60_000 && age < 30 * 60_000 && !remindedReview.has(id)) {
      remindedReview.add(id);
      play = true;
    }
  }
  if (play && !isNightTime()) playDoneTone();
}

const talkButton = s => (canTalk(s) ? `<button class="ghost review-ok" data-talk="${esc(s.id)}">${s.tengen.lead ? '和负责人说话' : '和它说话'}</button>` : '');
function renderSessions() {
  const list = visibleSessions();
  const now = serverNow();
  reviewSounds(list);
  $('#sessions').innerHTML = list.length ? list.map(s => {
    const st = STATUS[s.status] || STATUS.running;
    // 命令执行期间没有新事件是正常的，不算卡住
    const stalled = s.status === 'running' && !isToolRunning(s) && (now - s.updatedAt) > 120_000;
    const timerHtml = s.status === 'running' && s.turnStartedAt
      ? `<span class="timer" data-since="${s.turnStartedAt}">${durClock(now - s.turnStartedAt)}</span>`
      : (s.status === 'done' && s.turnDurationMs ? `<span class="timer">用时 ${durClock(s.turnDurationMs)}</span>` : '');
    let bodyBox = '';
    if (s.status === 'attention') {
      bodyBox = `<div class="note">⚠ ${esc(s.note || '正在等待你的确认或输入')}</div>`
        + `<div class="s-acts">${canRemote() ? `<button class="review-ok" data-remote="${esc(s.id || '')}">去处理</button>` : ''}${talkButton(s)}</div>`;
    } else if (s.status === 'done') {
      const doneAgo = now - (s.doneAt || s.updatedAt) > 90_000 ? `（${ago(s.doneAt || s.updatedAt)}完成）` : '';
      bodyBox = `<div class="action done-box">✓ 本轮已完成${doneAgo}${s.reply ? ' · ' + esc(s.reply) : '，可以回电脑验收了'}</div>
        <div class="s-acts"><button class="ghost review-ok" data-review="${esc(s.key)}" data-done="${s.doneAt || s.updatedAt}">已看过</button>${talkButton(s)}</div>`;
    } else if (stalled) {
      bodyBox = `<div class="action stalled">⏳ 已超过 2 分钟无新动作，可能卡住或等你操作</div>`;
    } else if (isToolRunning(s) && s.toolStartedAt && now - s.toolStartedAt > 60_000) {
      // 长命令：显示已经跑了多久，而不是「可能卡住」
      bodyBox = `<div class="action">▶ ${esc(s.action || s.tool || '执行命令')} · 已运行 <span class="timer" data-since="${s.toolStartedAt}">${durClock(now - s.toolStartedAt)}</span></div>`;
    } else {
      bodyBox = `<div class="action">${s.action ? '⚙ ' + esc(s.action) : (s.tool ? '⚙ ' + esc(s.tool) : '💭 思考方案中…')}</div>`;
    }
    if (!['attention', 'done'].includes(s.status)) bodyBox += talkButton(s);
    const ctx = s.contextPct != null
      ? `<div class="ctx-bar ${s.contextPct >= 80 ? 'warn' : ''}"><span>上下文 ${Math.round(s.contextPct)}%</span>
          <div class="track"><div class="fill" style="width:${Math.min(100, s.contextPct)}%"></div></div></div>` : '';
    return `<div class="card session" data-key="${esc(s.key)}" style="--c:${st.c}">
      <div class="top">
        <div class="s-av" style="--c:${srcColor(s.source)}"><img src="${avatarFor(s.source)}" alt=""></div>
        <span class="proj">${esc(s.project || s.id)}</span>
        ${timerHtml}
        <span class="pill ${esc(s.status)}">${st.icon} ${st.label}</span>
      </div>
      ${s.prompt ? `<div class="prompt">「${esc(s.prompt)}」</div>` : ''}
      ${bodyBox}
      ${teamHtml(s)}
      ${ctx}
      <div class="meta"><span>${esc(NAMES[s.source] || '')}${s.model ? ' · ' + esc(s.model) : ''}</span><span class="hint">点击查看对话与思考 ›</span></div>
    </div>`;
  }).join('') : '<div class="blank">当前空闲<br><span class="small">Claude Code、Antigravity 或 Codex 开始工作后会实时出现在这里</span></div>';

  const ovMax = 2;
  $('#ovSessions').innerHTML = (list.slice(0, ovMax).map(s => {
    const st = STATUS[s.status];
    const right = s.status === 'running' && s.turnStartedAt
      ? `<span class="s timer" data-since="${s.turnStartedAt}">${durClock(now - s.turnStartedAt)}</span>`
      : `<span class="s">${s.status === 'done' ? ago(s.doneAt || s.updatedAt) : ago(s.updatedAt)}</span>`;
    const sub = s.status === 'done' ? (s.project || s.id) : (s.action || s.prompt || s.project || s.id);
    return `<div class="ov-sess" data-key="${esc(s.key)}"><span class="pill ${s.status}" style="margin:0">${st.icon} ${st.label}</span>
      <span class="p">${esc(sub)}</span>${right}</div>`;
  }).join('') + (list.length > ovMax ? `<div class="ov-more muted small">还有 ${list.length - ovMax} 个会话，左滑到「任务」页查看</div>` : ''))
    || '<div class="muted small">当前空闲</div>';
  if (detailKey) maybeRefreshDetail();
  checkAttentionAlert();
}

// ===== 需要确认强提醒（弹窗 + Web Audio 提示音 + 震动） =====
let audioCtx = null, alertSession = null, alertPreview = false;
const dismissedAlerts = new Map(), chimedAlerts = new Map();
function playAlertTone() {
  if (!settings.alertSound) return;
  try { navigator.vibrate?.([220, 100, 220, 100, 320]); } catch {}
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const now = audioCtx.currentTime;
    [[880, 0, .14], [1174.66, .16, .22]].forEach(([freq, off, durSec]) => {
      const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
      osc.type = 'triangle'; osc.frequency.setValueAtTime(freq, now + off);
      gain.gain.setValueAtTime(.001, now + off);
      gain.gain.exponentialRampToValueAtTime(.18, now + off + .02);
      gain.gain.exponentialRampToValueAtTime(.001, now + off + durSec);
      osc.connect(gain); gain.connect(audioCtx.destination);
      osc.start(now + off); osc.stop(now + off + durSec + .02);
    });
  } catch {}
}
function showAlert(s, isPreview = false) {
  alertSession = s; alertPreview = isPreview;
  $('#alertAvatar').innerHTML = `<img src="${avatarFor(s.source)}" alt="">`;
  $('#alertProj').textContent = s.project || s.id || 'AI 会话';
  $('#alertSub').textContent = `${NAMES[s.source] || 'AI'}${s.model ? ' · ' + s.model : ''} · ${isPreview ? '提醒预览' : ago(s.updatedAt)}`;
  $('#alertMsg').textContent = s.note || '正在等待你的确认或输入，请回电脑处理。';
  $('#alertOpen').hidden = isPreview;
  $('#alertRemote').hidden = isPreview || !canRemote();
  $('#alertOpen').classList.toggle('ghost', !$('#alertRemote').hidden);
  $('#alertOverlay').hidden = false;
}
function hideAlert(remember = false) {
  if (remember && alertSession && !alertPreview) dismissedAlerts.set(alertSession.key, alertSession.attentionSince || alertSession.updatedAt);
  alertSession = null; alertPreview = false;
  $('#alertOverlay').hidden = true;
  showNextQuotaAlert();
}
function checkAttentionAlert() {
  if (alertPreview) return;
  const sinceOf = x => x.attentionSince || x.updatedAt; // 同一次「需要处理」期间的多个事件只提醒一次
  // 还没被「我知道了」关掉的待处理会话（可能有好几个）
  const pending = activeSessions().filter(x => x.status === 'attention' && dismissedAlerts.get(x.key) !== sinceOf(x));
  // 正在显示的那个已经处理完（或已关掉）：先收起，不能一直挂着
  if (alertSession && !pending.some(x => x.key === alertSession.key && sinceOf(x) === sinceOf(alertSession))) hideAlert(false);
  const s = pending[0];
  if (!s) return;
  const since = sinceOf(s);
  showAlert(s, false);
  if (chimedAlerts.get(s.key) !== since) {
    chimedAlerts.set(s.key, since);
    wakeForAlert();
    playAlertTone();
  }
}
$('#alertOpen')?.addEventListener('click', () => {
  const k = alertSession?.key;
  hideAlert(true);
  if (k) openDetail(k);
});
// 在 App 里、并且和电脑上的 Tengen 配对过：打开 App 内置的页面看完整内容。旧版 App 没有这个能力，不显示按钮
function canRemote() { try { return !!window.AidNative?.isPaired?.(); } catch { return false; } }
// 看对话、和负责人说话。上一版 App 只有「去处理」
function canTalk(s) { return !!s.tengen && !!s.id && canRemote() && !!window.AidNative.openTalk; }
function openRemote(s) { window.AidNative.openRemote(settings.theme, String(s?.id || '')); }
$('#alertRemote')?.addEventListener('click', () => { const s = alertSession; hideAlert(true); openRemote(s); });
$('#alertDismiss')?.addEventListener('click', () => hideAlert(true));
$('#alertOverlay')?.addEventListener('click', e => { if (e.target === $('#alertOverlay')) hideAlert(true); });
$('#testAlert')?.addEventListener('click', () => {
  showAlert({ key: '__preview', source: 'claude', project: 'ai-dashboard', model: 'Claude', note: '示例：即将执行敏感命令或等待你的确认（点击「我知道了」关闭）', updatedAt: Date.now() }, true);
  playAlertTone();
});
document.addEventListener('pointerdown', () => {
  if (audioCtx?.state === 'suspended') audioCtx.resume().catch(() => {});
}, { passive: true });

// ===== 额度预警：跨过 80% / 95% 各弹一次，窗口重置后重新计 =====
// 记录存在本机，刷新页面不会重复提醒。数据过期或读取出错时不判断，免得拿旧数字误报。
const QUOTA_REC_KEY = 'aid_quota_alerts';
const quotaRecs = JSON.parse(localStorage.getItem(QUOTA_REC_KEY) || '{}');
let quotaAlertQueue = [], quotaAlertShown = null, quotaAlertTimer = null;
function playQuotaTone(level) {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const now = audioCtx.currentTime;
    // 下行音，和「需要确认」的上行音区分开；95% 多响一声
    const notes = level >= 95 ? [[987.77, 0], [783.99, .2], [587.33, .4]] : [[880, 0], [659.25, .2]];
    notes.forEach(([freq, off]) => {
      const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
      osc.type = 'sine'; osc.frequency.setValueAtTime(freq, now + off);
      gain.gain.setValueAtTime(.001, now + off);
      gain.gain.exponentialRampToValueAtTime(.16, now + off + .02);
      gain.gain.exponentialRampToValueAtTime(.001, now + off + .3);
      osc.connect(gain); gain.connect(audioCtx.destination);
      osc.start(now + off); osc.stop(now + off + .32);
    });
  } catch {}
}
function checkQuotaAlerts() {
  let changed = false;
  for (const source of SOURCES) {
    if (!sourceOk(source)) continue;
    const q = quota(source);
    for (const row of [q.h5, q.d7]) {
      if (!row) continue;
      const key = `${source}:${row.win}`;
      const { fire, rec } = AidQuota.checkLevel(quotaRecs[key], { pct: row.pct, resetsAt: row.resetsAt });
      if (JSON.stringify(rec) !== JSON.stringify(quotaRecs[key])) { quotaRecs[key] = rec; changed = true; }
      if (fire && settings.quotaAlert) {
        quotaAlertQueue = quotaAlertQueue.filter(a => a.key !== key); // 同一窗口只留最新一条
        quotaAlertQueue.push({ key, source, row, level: fire, f: forecastFor(source, row) });
      }
    }
  }
  if (changed) localStorage.setItem(QUOTA_REC_KEY, JSON.stringify(quotaRecs));
  showNextQuotaAlert();
}
function showQuotaAlert(a, isPreview = false) {
  quotaAlertShown = a;
  const crit = a.level >= 95;
  const winName = a.row.win === 'seven_day' ? '7 天' : '5 小时';
  $('#quotaAlert').classList.toggle('crit', crit);
  $('#quotaAvatar').innerHTML = `<img src="${avatarFor(a.source)}" alt="">`;
  $('#quotaTag').textContent = crit ? '⛔ 额度即将用完' : '⚠ 额度接近上限';
  $('#quotaTitle').textContent = `${NAMES[a.source]} ${winName}额度已用 ${a.row.pct}%`;
  $('#quotaSub').textContent = [`剩 ${a.row.left}%`, resetCountdown(a.row.resetsAt), isPreview ? '提醒预览' : ''].filter(Boolean).join(' · ');
  const fText = AidQuota.forecastText(a.f);
  $('#quotaMsg').textContent = fText ? fText + '。' : (crit ? '额度快见底了，注意安排剩下的任务。' : '已用过八成，注意安排剩下的任务。');
  $('#quotaAlert').hidden = false;
  clearTimeout(quotaAlertTimer);
  quotaAlertTimer = setTimeout(() => hideQuotaAlert(), 5 * 60_000); // 没人在跟前也别一直挡着看板，卡片上的标记还在
  if (isPreview || !isNightTime()) playQuotaTone(a.level); // 夜间调暗时段只弹窗不出声
}
function hideQuotaAlert() {
  clearTimeout(quotaAlertTimer);
  quotaAlertShown = null;
  $('#quotaAlert').hidden = true;
  showNextQuotaAlert();
}
function showNextQuotaAlert() {
  // 「需要确认」更急，先让它；一次只弹一个
  if (quotaAlertShown || alertSession || !quotaAlertQueue.length) return;
  showQuotaAlert(quotaAlertQueue.shift());
}
$('#quotaDismiss')?.addEventListener('click', () => hideQuotaAlert());
$('#quotaOpen')?.addEventListener('click', () => {
  const a = quotaAlertShown;
  hideQuotaAlert();
  if (a) { settings.usageWin = a.row.win === 'seven_day' ? 'd7' : 'h5'; saveSettings(false); setUsageView('recap', false); render(); }
  const i = pages.findIndex(p => p.matches('.usage-page'));
  if (i >= 0) goTo(i);
});
$('#quotaAlert')?.addEventListener('click', e => { if (e.target === $('#quotaAlert')) hideQuotaAlert(); });
$('#testQuotaAlert')?.addEventListener('click', () => {
  const resetsAt = Date.now() + 2 * 3600_000;
  showQuotaAlert({ key: '__preview', source: 'claude', level: 95, row: { win: 'five_hour', pct: 96, left: 4, resetsAt },
    f: { kind: 'out', etaMs: 25 * 60_000 } }, true);
});

// ===== 会话详情弹窗 =====
// 兜底清理：电脑端采集器已经会去掉这些自动插入的内容，这里再过滤一遍，旧数据也能正常显示
function cleanText(text) {
  return String(text || '')
    .replace(/<(system-reminder|local-command-stdout|local-command-stderr|local-command-caveat|command-stdout|command-stderr|command-message|task-notification|user-prompt-submit-hook)\b[^>]*>[\s\S]*?<\/\1>/g, '')
    .replace(/<command-name>\s*\/?([\s\S]*?)\s*<\/command-name>\s*(?:<command-args>\s*([\s\S]*?)\s*<\/command-args>)?/g, (_, c, a) => `/${c}${a ? ' ' + a : ''}`)
    .replace(/<\/?(pasted_content|bash-input|command-args)\b[^>]*>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
// 简单 Markdown：代码块、`代码`、**加粗**、标题、列表。先转义再替换，不会注入 HTML
function md(text) {
  const blocks = [];
  let h = esc(text).replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, code) => `\u0000${blocks.push(code.replace(/\n$/, '')) - 1}\u0000`);
  h = h
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/^#{1,6}\s+(.+)$/gm, '<b class="md-h">$1</b>')
    .replace(/^(\s*)[-*]\s+/gm, '$1• ');
  return h.replace(/\u0000(\d+)\u0000/g, (_, i) => `<pre class="md-code">${blocks[i]}</pre>`);
}
const TOOL_ICON = [[/^修改|^编辑/, '✏️'], [/^阅读|^读取/, '📄'], [/^运行|^执行/, '▶'], [/^搜索|^检索/, '🔍'], [/^上网|^打开网页/, '🌐'], [/^派出子任务/, '🧩'], [/^向你提问/, '❓']];
const toolChip = t => `<span>${(TOOL_ICON.find(([re]) => re.test(t)) || [0, '⚙'])[1]} ${esc(t)}</span>`;
const expandedMsgs = new Set(); // 已展开的长消息，详情刷新时保持展开
const isLong = t => t.length > 360 || t.split('\n').length > 7;

function renderMessages(msgs, s) {
  const out = [];
  let steps = null; // 连续几条只调用工具的消息合并成一行时间线
  const flush = () => {
    if (!steps) return;
    // 连续相同的步骤合并成「×N」，比如反复运行同一个命令
    const runs = [];
    for (const t of steps.tools) {
      if (runs.length && runs[runs.length - 1].t === t) runs[runs.length - 1].n++;
      else runs.push({ t, n: 1 });
    }
    const labels = runs.map(r => (r.n > 1 ? `${r.t} ×${r.n}` : r.t));
    const shown = labels.slice(-6), more = labels.length - shown.length;
    const when = steps.t0 === steps.t1 || hhmm(steps.t0) === hhmm(steps.t1) ? hhmm(steps.t0) : `${hhmm(steps.t0)}–${hhmm(steps.t1)}`;
    out.push(`<div class="msg steps"><span class="when">${when}</span>
      <div class="msg-tools">${more > 0 ? `<span class="more-steps">前面还有 ${more} 步</span>` : ''}${shown.map(toolChip).join('')}</div></div>`);
    steps = null;
  };
  msgs.forEach((m, i) => {
    const text = cleanText(m.text);
    if (m.role === 'event') { flush(); out.push(`<div class="msg-event">⏹ ${esc(text)} · ${hhmm(m.t)}</div>`); return; }
    if (m.role !== 'user' && !m.thinking && !text && m.tools?.length) {
      steps ||= { t0: m.t, t1: m.t, tools: [] };
      steps.t1 = m.t; steps.tools.push(...m.tools);
      return;
    }
    if (!text && !m.thinking && !m.tools?.length) return; // 清理后什么都不剩（比如整条都是系统提醒）
    flush();
    const id = `${m.t}-${i}`;
    const head = `<div class="msg-meta"><span>${m.role === 'user' ? '你' : esc(NAMES[s?.source] || 'AI')}</span>
      ${m.model ? `<span>${esc(m.model)}</span>` : ''}<span>${hhmm(m.t)}</span></div>`;
    const think = m.thinking ? `<details class="think"><summary>💭 思考过程（点击展开）</summary><pre>${esc(m.thinking)}</pre></details>` : '';
    const long = text && isLong(text), open = expandedMsgs.has(id);
    const body = text ? `<div class="msg-text md ${long && !open ? 'clamp' : ''}">${md(text)}</div>
      ${long ? `<button class="more" data-id="${id}">${open ? '收起' : '展开全文'}</button>` : ''}` : '';
    const tools = m.tools?.length ? `<div class="msg-tools">${m.tools.map(toolChip).join('')}</div>` : '';
    out.push(`<div class="msg ${m.role}">${head}${think}${body}${tools}</div>`);
  });
  flush();
  return out.join('');
}
document.addEventListener('click', e => {
  const b = e.target.closest('#detailBody .more'); if (!b) return;
  const textEl = b.previousElementSibling;
  const open = textEl.classList.toggle('clamp') === false;
  open ? expandedMsgs.add(b.dataset.id) : expandedMsgs.delete(b.dataset.id);
  b.textContent = open ? '收起' : '展开全文';
});
let detailKey = null, detailUpdated = 0;
async function loadDetail(key, keepScroll = false) {
  const body = $('#detailBody');
  const prevBottom = keepScroll && (body.scrollHeight - body.scrollTop - body.clientHeight < 60);
  const s = state.sessions?.[key];
  const st = STATUS[s?.status] || STATUS.idle;
  $('#detailTitle').innerHTML = `<i class="swatch" style="background:${srcColor(s?.source)}"></i>
    <span>${esc(s?.project || key)}</span><span class="pill ${esc(s?.status || 'idle')}" style="margin-left:4px">${st.icon} ${st.label}</span>
    <span class="sub">${esc(s?.model || '')}</span>`;
  if (!keepScroll) body.innerHTML = '<div class="muted small">加载中…</div>';
  try {
    const r = await fetch(`api/session?key=${encodeURIComponent(key)}&token=${encodeURIComponent(token)}`);
    if (!r.ok) throw new Error(r.status);
    const data = await r.json();
    if (detailKey !== key) return;
    detailUpdated = data.session?.updatedAt || Date.now();
    const msgs = data.messages || [];
    body.innerHTML = (msgs.length && renderMessages(msgs, s)) || '<div class="blank">暂无对话详情<br><span class="small">下次 AI 触发新动作时会自动同步最近对话与思考过程</span></div>';
    if (!keepScroll || prevBottom) body.scrollTop = body.scrollHeight;
  } catch {
    if (detailKey === key && !keepScroll) body.innerHTML = '<div class="blank">加载失败</div>';
  }
}
function openDetail(key) {
  if (detailKey !== key) expandedMsgs.clear();
  detailKey = key; detailUpdated = 0;
  $('#detail').hidden = false;
  loadDetail(key, false);
}
function closeDetail() { detailKey = null; $('#detail').hidden = true; }
function maybeRefreshDetail() {
  const s = state.sessions?.[detailKey];
  if (s && s.updatedAt !== detailUpdated) loadDetail(detailKey, true);
}
document.addEventListener('click', e => {
  const remote = e.target.closest('[data-remote]');
  if (remote) { openRemote({ id: remote.dataset.remote }); return; }
  const talk = e.target.closest('[data-talk]');
  if (talk) { window.AidNative.openTalk(settings.theme, talk.dataset.talk); return; }
  const ok = e.target.closest('.review-ok');
  if (ok) { markReviewed(ok.dataset.review, Number(ok.dataset.done)); render(); return; }
  const card = e.target.closest('.session[data-key], .ov-sess[data-key]');
  if (card) { openDetail(card.dataset.key); return; }
  if (e.target === $('#detail') || e.target.closest('#detailClose')) closeDetail();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && detailKey) closeDetail(); });

function renderSettingsInfo() {
  const el = $('#devices');
  if (!el) return;
  const d = Object.entries(state.devices || {}).map(([k, t]) => `${esc(k)}（${ago(t)}）`).join('，');
  el.innerHTML = d ? `已连接的电脑：${d}` : '还没有电脑推送过数据。';
}

function render() {
  SOURCES.forEach(renderOverviewProvider);
  renderUsagePage();
  renderSessions();
  checkQuotaAlerts();
  renderSettingsInfo();
  requestAnimationFrame(() => { drawCharts(); drawTrend(); document.dispatchEvent(new Event('aid:render')); });
}

// ===== 时钟、翻页、常亮 =====
function tick() {
  const now = new Date();
  $('#clock').textContent = hhmm(now);
  $('#date').textContent = now.toLocaleDateString(undefined, { month: 'long', day: 'numeric', weekday: 'long' });
  updateNight(now);
  updateStatusBar();
  const ts = serverNow(); // data-since 是服务器时间，用服务器时钟算，手机时钟不准也不影响
  document.querySelectorAll('.timer[data-since]').forEach(el => {
    el.textContent = durClock(ts - Number(el.dataset.since));
  });
}

// ===== 夜间调暗 =====
// 浏览器里只能盖一层黑色遮罩；在安卓 App 里由原生代码真正把背光调低。
// 夜里有「需要确认」时临时亮起 60 秒，免得看不见。
let nightWakeUntil = 0, lastBrightness = null;
function isNightTime(now = new Date()) {
  const h = now.getHours();
  return !!settings.dimNight && (h >= 23 || h < 7);
}
function updateNight(now = new Date()) {
  const dim = isNightTime(now) && Date.now() > nightWakeUntil;
  const nativeDim = !!NATIVE?.setBrightness;
  $('#dimmer').classList.toggle('on', dim);
  $('#dimmer').classList.toggle('soft', dim && nativeDim); // 背光已调低，遮罩只需很淡
  if (dim) document.documentElement.dataset.dim = '1'; // CSS 动画和特效粒子据此暂停
  else delete document.documentElement.dataset.dim;
  if (nativeDim) {
    const want = dim ? 0.02 : -1; // -1 = 交还系统亮度
    if (want !== lastBrightness) { lastBrightness = want; try { NATIVE.setBrightness(want); } catch { } }
  }
}
function wakeForAlert() {
  if (!isNightTime()) return;
  nightWakeUntil = Date.now() + 60_000;
  updateNight();
}

// ===== 状态横幅：与服务器断开 / 电脑太久没有上报 =====
// 副屏最怕「看起来正常，其实数据早就停了」，所以过期时明确提示并把卡片变灰。
let serverOffset = 0; // 服务器时钟 - 手机时钟，用来比较服务器记录的时间戳
const STALE_MS = 5 * 60 * 1000;
function lastReport() {
  const times = Object.values(state.devices || {}).map(Number).filter(Boolean);
  return times.length ? Math.max(...times) : 0;
}
function updateStatusBar() {
  const bar = $('#statusBar');
  if (!bar) return;
  const now = Date.now();
  let text = '', kind = '';
  const silent = lastReport() ? now + serverOffset - lastReport() : 0;
  const batt = batteryProblem();
  if (Date.now() < battTipUntil && $('#batt')?.title) {
    kind = batt?.kind || '';
    text = '手机：' + $('#batt').title;
  } else if (token && silentFor() > 50_000) {
    kind = 'bad';
    text = lastMsg ? `与服务器断开，正在重连…（数据停在 ${ago(lastMsg)}）` : '连不上服务器，正在重试…';
  } else if (batt?.kind === 'bad') {
    ({ kind, text } = batt); // 过热比数据过期更要紧
  } else if (silent > STALE_MS) {
    kind = 'warn';
    text = `电脑已 ${dur(silent)}没有上报，下面的数据可能已过期`;
  } else if (!pages[current]?.matches('.overview, .usage-page')) {
    // 电脑在线，但某个来源读不到：把最该处理的那条放到横幅上（读取失败优先于单纯没更新）。
    // 总览和统计页的卡片上已经写了，就不在横幅上重复。
    const probs = SOURCES.filter(hasSource).map(sourceProblem).filter(Boolean).sort((a, b) => !!b.err - !!a.err);
    if (probs.length) {
      kind = 'warn';
      text = probs[0].text + (probs.length > 1 ? `（另有 ${probs.length - 1} 项）` : '');
    }
  }
  if (!text && batt) ({ kind, text } = batt); // 偏热、电量低等，排在其它提示之后
  document.documentElement.classList.toggle('stale', silent > STALE_MS);
  if (bar.dataset.text !== text) {
    bar.dataset.text = text;
    bar.textContent = text ? (kind === 'bad' ? '⚠ ' : '') + text : '';
    bar.className = 'status-bar ' + kind;
    bar.hidden = !text;
    document.documentElement.classList.toggle('has-banner', !!text); // 页面整体下移，横幅不压住卡片标题
  }
}

// ===== 手机电量与温度 =====
// 副屏长期插着电，发热和电池老化是最常见的问题。App 里由原生代码读电量、温度和电池健康；
// 浏览器里只能读到电量和是否在充电。
let phone = null; // { level, charging, plugged, tempC, health }
const HEALTH_TEXT = { overheat: '过热', dead: '已损坏', over_voltage: '电压过高', cold: '温度过低', failure: '故障' };
async function readBattery() {
  try {
    if (NATIVE?.getBattery) phone = JSON.parse(NATIVE.getBattery());
    else if (navigator.getBattery) {
      const b = await navigator.getBattery();
      phone = { level: Math.round(b.level * 100), charging: b.charging };
    }
  } catch { phone = null; }
  renderBattery();
  updateStatusBar();
}
function batteryProblem() {
  if (!phone || phone.level == null || phone.level < 0) return null;
  const t = phone.tempC;
  if ((t != null && t >= 45) || phone.health === 'overheat')
    return { kind: 'bad', text: `手机温度 ${t != null ? Math.round(t) + '°C' : '过高'}，已经过热：建议拔掉电源、取下保护壳，放到通风的地方` };
  if (t != null && t >= 40) return { kind: 'warn', text: `手机温度 ${Math.round(t)}°C，偏高：可以调低亮度，或者换个通风的位置` };
  if (HEALTH_TEXT[phone.health]) return { kind: 'warn', text: `手机电池状态异常（${HEALTH_TEXT[phone.health]}），建议检查电池` };
  if (!phone.charging && phone.level <= 20) return { kind: 'warn', text: `手机没在充电，电量只剩 ${phone.level}%` };
  return null;
}
function renderBattery() {
  const el = $('#batt');
  if (!el) return;
  if (!phone || phone.level == null || phone.level < 0) { el.hidden = true; return; }
  const p = batteryProblem();
  el.hidden = false;
  el.className = 'batt' + (p ? ' ' + p.kind : '');
  el.innerHTML = `<span class="batt-icon"><i style="height:${Math.max(6, phone.level)}%"></i></span>${phone.charging ? '⚡' : ''}${phone.level}%`;
  const plug = { ac: '充电器', usb: 'USB', wireless: '无线充电' }[phone.plugged];
  el.title = [`电量 ${phone.level}%`, phone.charging ? `充电中${plug ? '（' + plug + '）' : ''}` : '未充电',
    phone.tempC != null ? `温度 ${phone.tempC.toFixed(1)}°C` : '', HEALTH_TEXT[phone.health] ? `电池${HEALTH_TEXT[phone.health]}` : '']
    .filter(Boolean).join(' · ');
}
// 点一下电量，用横幅位置短暂显示详情（手机上没有鼠标悬停）
let battTipUntil = 0;
$('#batt')?.addEventListener('click', () => { battTipUntil = Date.now() + 4000; updateStatusBar(); setTimeout(updateStatusBar, 4100); });
setInterval(readBattery, 60_000);

// ===== 防烧屏：每 3 分钟把整个画面挪几个像素，肉眼几乎看不出来 =====
const SHIFTS = [[0, 0], [3, 0], [3, 3], [0, 3], [-3, 3], [-3, 0], [-3, -3], [0, -3], [3, -3]];
let shiftIndex = 0;
setInterval(() => {
  shiftIndex = (shiftIndex + 1) % SHIFTS.length;
  const [x, y] = SHIFTS[shiftIndex];
  document.documentElement.style.setProperty('--shift-x', x + 'px');
  document.documentElement.style.setProperty('--shift-y', y + 'px');
}, 3 * 60 * 1000);

if (!isAdmin) document.getElementById('pgSettings')?.remove();
const pager = $('#pager');
const pages = [...document.querySelectorAll('.page')];
let current = 0;
pages.forEach((p, i) => {
  const b = document.createElement('button');
  b.setAttribute('aria-label', p.dataset.title);
  b.title = p.dataset.title;
  b.onclick = () => goTo(i);
  $('#dots').appendChild(b);
});
function goTo(i) { pager.scrollTo({ left: i * pager.clientWidth, behavior: 'smooth' }); }
function onScroll() {
  const i = Math.round(pager.scrollLeft / pager.clientWidth);
  if (i === current && $('#dots').children[i].classList.contains('on')) return;
  current = i;
  [...$('#dots').children].forEach((d, k) => d.classList.toggle('on', k === i));
  localStorage.setItem('aid_page', i);
  document.dispatchEvent(new CustomEvent('aid:page', { detail: i }));
}
pager.addEventListener('scroll', onScroll, { passive: true });
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { pager.scrollTo({ left: current * pager.clientWidth }); render(); }, 150);
});
document.addEventListener('keydown', e => {
  if (e.key === 'ArrowRight') goTo(Math.min(pages.length - 1, current + 1));
  if (e.key === 'ArrowLeft') goTo(Math.max(0, current - 1));
});

let lastTouch = Date.now(), lastCycle = Date.now();
['pointerdown', 'scroll'].forEach(ev => pager.addEventListener(ev, () => { lastTouch = Date.now(); }, { passive: true }));
setInterval(() => {
  const every = Math.max(5, Number(settings.cycleSec) || 20) * 1000;
  if (!settings.autoCycle || detailKey || alertSession || quotaAlertShown || Date.now() - lastTouch < 60000 || Date.now() - lastCycle < every) return;
  lastCycle = Date.now();
  // 横屏的统计页一次只显示一块：先走势、再复盘，然后才翻到下一页
  if (oneViewMedia.matches && pages[current]?.matches('.usage-page')) {
    if ($('.usage-page').dataset.view === 'trend') { setUsageView('recap', false); render(); return; }
    setUsageView('trend', false);
  }
  const cycleCount = isAdmin ? pages.length - 1 : pages.length;
  goTo((current + 1) % cycleCount); // 自动翻页不经过「设置」页
}, 1000);

// 在安卓 App（android/）里运行时，由原生代码负责常亮、全屏和服务器地址
const NATIVE = window.AidNative || null;

let wakeLock = null;
async function updateWake() {
  if (NATIVE) { NATIVE.setKeepScreenOn(!!settings.wake); return; }
  try {
    if (settings.wake && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      if (!wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); }
    } else if (wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* 需要 HTTPS 且页面可见 */ }
}
document.addEventListener('visibilitychange', updateWake);

async function goLandscape() {
  try {
    if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
    await screen.orientation?.lock?.('landscape');
  } catch { /* 部分浏览器只在全屏或安装为应用后允许锁定方向 */ }
}

// ===== 手机端快捷换肤弹窗 =====
function buildQuickThemes() {
  const el = $('#quickThemes');
  if (!el) return;
  el.innerHTML = Object.entries(THEMES).map(([k, t]) =>
    `<button class="theme-btn ${k === settings.theme ? 'on' : ''} ${t.fx ? 'fx-' + t.fx : ''}" data-k="${k}" style="background-color:${t.bg};color:${t.text}">${t.name}${t.fx ? ' <span class="fx-tag">特效</span>' : ''}
      <div class="chips"><i style="background:${t.card};border:1px solid ${t.border}"></i><i style="background:${t.accent}"></i><i style="background:${(t.series || SERIES[t.mode]).gemini}"></i></div></button>`).join('');
}
$('#skinBtn')?.addEventListener('click', () => { buildQuickThemes(); $('#themeModal').hidden = false; });
$('#themeModalClose')?.addEventListener('click', () => { $('#themeModal').hidden = true; });
$('#themeModal')?.addEventListener('click', e => {
  if (e.target === $('#themeModal')) { $('#themeModal').hidden = true; return; }
  const b = e.target.closest('.theme-btn'); if (!b) return;
  settings.theme = b.dataset.k; settings.accent = '';
  saveSettings(isAdmin);
  applyTheme(); buildQuickThemes(); buildSettings(); render();
  $('#themeModal').hidden = true;
});

// ===== 手机配对二维码（仅电脑端 #admin） =====
// 安卓 App：aidashboard://connect?server=…&token=…，系统相机扫码直接打开 App，确认后保存。
// 手机浏览器：普通网址，带 #token=，扫码直接打开看板。二维码里只放只读的查看口令，不放 INGEST_TOKEN。
let pairKind = 'app', pairTimer = null;
function loadQrLib() {
  if (window.qrcode) return Promise.resolve();
  return new Promise((ok, fail) => {
    const sc = Object.assign(document.createElement('script'), { src: 'vendor/qrcode.js', onload: ok, onerror: fail });
    document.head.appendChild(sc);
  });
}
function qrSvg(text) {
  const qr = window.qrcode(0, 'M'); // 0 = 按内容长度自动选版本
  qr.addData(text, 'Byte');
  qr.make();
  const n = qr.getModuleCount(), q = 4; // 四周留 4 格空白，扫码更稳
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + q},${r + q}h1v1h-1z`;
  return `<svg viewBox="0 0 ${n + 2 * q} ${n + 2 * q}" shape-rendering="crispEdges" role="img" aria-label="配对二维码">
    <rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
async function showPairQr() {
  const box = $('#pairQr'), hint = $('#pairHint');
  if (!token) { hint.textContent = '请先用查看口令（VIEW_TOKEN）登录这个页面，二维码才能带上口令。'; hint.hidden = false; return; }
  const server = location.origin + location.pathname.replace(/[^/]*$/, '');
  const text = pairKind === 'app'
    ? `aidashboard://connect?server=${encodeURIComponent(server)}&token=${encodeURIComponent(token)}`
    : `${server}#token=${encodeURIComponent(token)}`;
  try { await loadQrLib(); } catch { hint.textContent = '二维码组件加载失败，请刷新页面重试。'; hint.hidden = false; return; }
  box.innerHTML = qrSvg(text);
  box.hidden = false;
  hint.textContent = pairKind === 'app'
    ? '用手机系统相机扫描，点弹出的链接会打开「AI 看板」App，确认地址后点「确认连接」。需要先装好 App。'
    : '用手机相机扫描，在浏览器里打开就是看板。之后可以「添加到主屏幕」。';
  hint.hidden = false;
  $('#pairShow').textContent = '隐藏二维码';
  // 二维码里有口令，2 分钟后自动收起，免得一直摆在屏幕上
  clearTimeout(pairTimer);
  pairTimer = setTimeout(hidePairQr, 120_000);
}
function hidePairQr() {
  clearTimeout(pairTimer);
  $('#pairQr').hidden = true; $('#pairQr').innerHTML = '';
  $('#pairHint').hidden = true;
  $('#pairShow').textContent = '显示配对二维码';
}
$('#pairShow')?.addEventListener('click', () => ($('#pairQr').hidden ? showPairQr() : hidePairQr()));
$('#pairKind')?.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  pairKind = b.dataset.k;
  $('#pairKind').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  if (!$('#pairQr').hidden) showPairQr();
});

// ===== 设置页（仅电脑端 #admin） =====
function buildSettings() {
  if (!isAdmin || !$('#themes')) return;
  $('#themes').innerHTML = Object.entries(THEMES).map(([k, t]) =>
    `<button class="theme-btn ${k === settings.theme ? 'on' : ''} ${t.fx ? 'fx-' + t.fx : ''}" data-k="${k}" style="background-color:${t.bg};color:${t.text}">${t.name}${t.fx ? ' <span class="fx-tag">特效</span>' : ''}
      <div class="chips"><i style="background:${t.card};border:1px solid ${t.border}"></i><i style="background:${t.accent}"></i><i style="background:${(t.series || SERIES[t.mode]).gemini}"></i></div></button>`).join('');
  $('#themes').onclick = e => {
    const b = e.target.closest('.theme-btn'); if (!b) return;
    settings.theme = b.dataset.k; settings.accent = ''; saveSettings(true); applyTheme(); buildSettings(); render();
  };
  const t = THEMES[settings.theme] || THEMES.night;
  $('#accent').value = settings.accent || t.accent;
  $('#accent').oninput = e => { settings.accent = e.target.value; saveSettings(true); applyTheme(); };
  $('#accentReset').onclick = () => { settings.accent = ''; saveSettings(true); applyTheme(); buildSettings(); };
  $('#scale').value = settings.scale;
  $('#scale').oninput = e => { settings.scale = Number(e.target.value); saveSettings(true); applyTheme(); };
  $('#adminToken').value = adminToken;
  $('#saveAdminToken').onclick = () => {
    adminToken = $('#adminToken').value.trim();
    localStorage.setItem('aid_admin_token', adminToken);
    pushSettingsToServer();
  };
  for (const id of ['budgetClaude', 'budgetClaude7d', 'budgetGemini', 'budgetGemini7d', 'cycleSec']) {
    $('#' + id).value = settings[id];
    $('#' + id).onchange = e => { settings[id] = e.target.value; saveSettings(true); render(); };
  }
  for (const id of ['wake', 'alertSound', 'quotaAlert', 'doneSound', 'autoCycle', 'dimNight']) {
    $('#' + id).checked = !!settings[id];
    $('#' + id).onchange = e => { settings[id] = e.target.checked; saveSettings(true); updateWake(); tick(); };
  }
}
$('#logout')?.addEventListener('click', () => { localStorage.removeItem('aid_token'); location.reload(); });
$('#fullscreen')?.addEventListener('click', goLandscape);
if (NATIVE) {
  const fsBtn = $('#fullscreen');
  if (fsBtn) fsBtn.closest('label').hidden = true; // App 本身就是全屏横屏
  const csBtn = $('#changeServer');
  if (csBtn) { csBtn.hidden = false; csBtn.onclick = () => NATIVE.openSetup(); }
  const qsBtn = $('#quickServerBtn');
  if (qsBtn) { qsBtn.hidden = false; qsBtn.onclick = () => NATIVE.openSetup(); }
  // 桌面模式：设为默认桌面后，断电重启、按 Home 键都会直接回到看板
  const hmBtn = $('#homeModeBtn');
  if (hmBtn && NATIVE.openHomeSettings) {
    const label = () => { hmBtn.textContent = NATIVE.isHomeModeEnabled?.() ? '退出桌面模式' : '桌面模式'; };
    hmBtn.hidden = false; label();
    hmBtn.onclick = () => {
      if (NATIVE.isHomeModeEnabled?.()) NATIVE.disableHomeMode(); // 去掉入口，系统自动回到原来的桌面
      else NATIVE.openHomeSettings(); // 启用入口并打开系统「默认桌面」设置
      setTimeout(label, 500);
    };
  }
}

// ===== 数据连接 =====
const tokenFromHash = hashParams.get('token');
if (tokenFromHash || hashParams.has('admin')) {
  if (tokenFromHash) localStorage.setItem('aid_token', tokenFromHash);
  history.replaceState(null, '', location.pathname + (isAdmin ? '#admin' : ''));
}
let token = localStorage.getItem('aid_token');
if (token) window.AidNative?.rememberToken?.(token);

function setConn(kind, text) { $('#conn').className = 'conn ' + kind; $('#conn').title = text; }

// lastMsg：最后一次真正收到服务器消息的时间；lastAttempt：最后一次尝试重连的时间。
// 两者要分开，否则每次重连都会把「多久没收到消息」清零，断线提示就永远不出现。
let es = null, lastMsg = 0, lastAttempt = 0;
const bootAt = Date.now();
const silentFor = () => Date.now() - (lastMsg || bootAt);
function onState(data) {
  state = data;
  lastMsg = Date.now();
  if (data.serverTime) serverOffset = data.serverTime - Date.now();
  try { NATIVE?.markOnline?.(); } catch { } // 告诉 App 已连上，重置自动重试的退避
  applyServerSettings(state.settings);
  setConn('ok', '实时连接');
  render();
}
function connect() {
  if (!token) { $('#login').hidden = false; return; }
  es?.close();
  lastAttempt = Date.now();
  es = new EventSource(`api/stream?token=${encodeURIComponent(token)}`);
  es.addEventListener('state', e => onState(JSON.parse(e.data)));
  es.addEventListener('ping', () => { lastMsg = Date.now(); setConn('ok', '实时连接'); });
  es.onerror = async () => {
    setConn('bad', '重连中');
    try {
      const r = await fetch(`api/state?token=${encodeURIComponent(token)}`);
      if (r.status === 401) { es.close(); localStorage.removeItem('aid_token'); token = null; $('#login').hidden = false; }
    } catch { /* 网络断开，EventSource 会自动重连 */ }
  };
}
// 看门狗：50 秒没收到任何消息（被反向代理缓冲或连接假死），重新连接并主动拉一次最新数据
setInterval(async () => {
  if (!token || silentFor() < 50_000 || Date.now() - lastAttempt < 15_000) return;
  setConn('bad', '重连中');
  connect();
  try { const r = await fetch(`api/state?token=${encodeURIComponent(token)}`); if (r.ok) onState(await r.json()); } catch { }
}, 10_000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && silentFor() > 25_000) connect(); });
$('#loginForm').onsubmit = e => {
  e.preventDefault();
  token = $('#tokenInput').value.trim();
  localStorage.setItem('aid_token', token);
  window.AidNative?.rememberToken?.(token);
  $('#login').hidden = true;
  trendTried = 0; trendErr = '';
  connect();
};

// ===== 启动 =====
applyTheme();
buildSettings();
tick();
setInterval(tick, 1000);
setInterval(() => { if (state.serverTime) render(); }, 30000); // 刷新「x 分钟前」
render();
connect();
updateWake();
readBattery();
// 已安装为应用时，第一次点屏幕自动锁定横屏
document.addEventListener('pointerdown', () => {
  if (matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches) screen.orientation?.lock?.('landscape').catch(() => {});
}, { once: true });
requestAnimationFrame(() => {
  const saved = Math.min(pages.length - 1, Number(localStorage.getItem('aid_page') || 0));
  pager.scrollTo({ left: saved * pager.clientWidth });
  onScroll();
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

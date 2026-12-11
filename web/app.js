'use strict';
// ===== 设置与主题 =====
const SERIES = { // 已用配色校验工具验证过的色值，按深浅模式分开
  dark: { claude: '#e76624', gemini: '#338ced' },
  light: { claude: '#f47230', gemini: '#257de0' },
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
            series: { claude: '#fcee0a', gemini: '#00f0ff' }, good: '#00ff9f', warning: '#ff9e1b', critical: '#ff003c' },
  farm:   { name: '田园', mode: 'light', fx: 'farm', bg: '#8fc6f2', card: '#f6e3b4', text: '#3d2412', muted: '#7a5634', border: '#8a4f24', accent: '#d9661c',
            series: { claude: '#d9661c', gemini: '#2f78c4' }, good: '#4d9a26', warning: '#c98a12', critical: '#c0392b' },
};
const STATUS_DEFAULTS = { good: '#0aac23', warning: '#fbb315', critical: '#dc3c3d' };
const DEFAULTS = {
  theme: 'night', accent: '', scale: 1,
  budgetClaude: '', budgetClaude7d: '', budgetGemini: '', budgetGemini7d: '',
  usageWin: 'h5', alertSound: true,
  wake: true, autoCycle: false, cycleSec: 20, dimNight: false, range: {},
};
const settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('aid_settings') || '{}') };
settings.range ||= {};
const saveSettings = () => localStorage.setItem('aid_settings', JSON.stringify(settings));

function applyTheme() {
  const t = THEMES[settings.theme] || THEMES.night;
  const s = t.series || SERIES[t.mode];
  const root = document.documentElement.style;
  for (const k of ['good', 'warning', 'critical']) root.setProperty(`--${k}`, t[k] || STATUS_DEFAULTS[k]);
  for (const k of ['bg', 'card', 'text', 'muted', 'border']) root.setProperty(`--${k}`, t[k]);
  root.setProperty('--accent', settings.accent || t.accent);
  root.setProperty('--claude', s.claude);
  root.setProperty('--gemini', s.gemini);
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
const hhmm = t => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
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
const toMs = v => (typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v) || null);
const NAMES = { claude: 'Claude', gemini: 'Antigravity' };
const vh = () => window.innerHeight;
function avatarFor(source) {
  const fx = THEMES[settings.theme]?.fx || '';
  const name = source === 'claude' ? 'claude' : 'agy';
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
const dayLabel = (t, short) => short ? mmdd(t) : new Date(t).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' });

// ===== 额度 =====
function makeRow(label, pct, resetText, estimated) {
  const left = Math.max(0, Math.round(100 - pct));
  return { label: estimated ? `${label}（估算）` : label, pct, left, right: `剩 ${left}%${resetText ? ' · ' + resetText : ''}` };
}
function quota(source) {
  const u = state.usage?.[source];
  const rl = state.limits?.[source]?.rate_limits;
  let h5 = null, d7 = null;
  if (rl?.five_hour?.used_percentage != null) {
    const r = toMs(rl.five_hour.resets_at);
    h5 = makeRow('5 小时额度', rl.five_hour.used_percentage, r ? `${hhmm(r)} 重置` : '', false);
  } else if (u) {
    const bud = Number(source === 'claude' ? settings.budgetClaude : settings.budgetGemini);
    if (bud > 0) {
      const b = source === 'claude' ? u.block : null;
      const val = b?.tokens ?? u.windows.h5.tokens ?? 0;
      h5 = makeRow('5 小时', val / bud * 100, b ? `${hhmm(b.end)} 重置` : '', true);
    }
  }
  if (rl?.seven_day?.used_percentage != null) {
    const r = toMs(rl.seven_day.resets_at);
    d7 = makeRow('7 天额度', rl.seven_day.used_percentage, r ? `${mmdd(r)} 重置` : '', false);
  } else if (u) {
    const bud7 = Number(source === 'claude' ? settings.budgetClaude7d : settings.budgetGemini7d);
    if (bud7 > 0) d7 = makeRow('7 天', (u.windows.d7.tokens || 0) / bud7 * 100, '', true);
  }
  return { u, h5, d7, color: `var(--${source})` };
}

// ===== 渲染 =====
let state = {};

function renderOverviewProvider(source) {
  const { u, h5, d7, color } = quota(source);
  const el = document.getElementById(source === 'claude' ? 'ovClaude' : 'ovGemini');
  const busy = activeSessions().some(s => s.source === source);
  const chips = [
    h5 ? `<span class="q-chip" style="--c:${color}">5h 剩 ${h5.left}%</span>` : '',
    d7 ? `<span class="q-chip" style="--c:${color}">7d 剩 ${d7.left}%</span>` : '',
  ].filter(Boolean).join('');
  el.style.setProperty('--c', color);
  el.innerHTML = `<div class="head"><i class="swatch" style="background:${color}"></i><span class="name">${NAMES[source]}</span>
      <span class="sub">${busy ? '工作中' : (u ? ago(u.updatedAt) : '暂无数据')}</span></div>
    <div class="avatar-stage">
      <div class="avatar-frame ${busy ? 'busy' : ''}" style="--c:${color}">
        <img src="${avatarFor(source)}" alt="${NAMES[source]}">
      </div>
    </div>
    ${chips ? `<div class="ov-quota-row">${chips}</div>` : (u?.models?.[0] ? `<div class="muted small" style="margin-bottom:4px">${esc(u.models[0].model)}</div>` : '')}
    <div class="foot">
      <div class="kv"><div class="v">${fmt(u?.windows?.h5?.tokens)}</div><div class="k">近 5 小时</div></div>
      <div class="kv"><div class="v">${fmt(u?.windows?.d7?.tokens)}</div><div class="k">近 7 天</div></div></div>`;
}

function renderUsageProvider(source) {
  const el = document.getElementById(source === 'claude' ? 'usClaude' : 'usGemini');
  const { u, h5, d7, color } = quota(source);
  const win = settings.usageWin === 'd7' ? 'd7' : 'h5';
  const row = win === 'd7' ? d7 : h5;
  el.style.setProperty('--c', color);
  if (!u) {
    el.innerHTML = `<div class="empty-state"><div><div class="eyebrow">${NAMES[source]}</div>
      还没有收到用量数据<br><span class="small">在电脑上运行 <code>node agent.mjs test</code> 试试</span></div></div>`;
    return;
  }
  const w = u.windows;
  const size = Math.round(Math.min(vh() * 0.28, 128));
  let gauge;
  if (row) {
    gauge = `${ring(row.pct, color, size, win === 'd7' ? '7天已用' : '5h已用')}
      <div class="us-num-wrap">
        <div class="bignum" style="font-size:1.9em">${fmt(win === 'd7' ? w.d7.tokens : (source === 'claude' && u.block ? u.block.tokens : w.h5.tokens))}</div>
        <div class="muted small" style="margin-top:4px">${esc(row.right)} ${flagFor(row.pct)}</div>
      </div>`;
  } else {
    const val = win === 'd7' ? w.d7.tokens : (source === 'claude' && u.block ? u.block.tokens : w.h5.tokens);
    const cap = win === 'd7' ? '近 7 天实际 tokens' : (source === 'claude' && u.block ? `5 小时窗口 · ${hhmm(u.block.end)} 重置` : '近 5 小时实际 tokens');
    gauge = `<div class="us-num-wrap">
      <div class="bignum" style="font-size:clamp(1.8rem, 7vh, 2.8rem)">${fmt(val)}</div>
      <div class="muted small" style="margin-top:4px">${esc(cap)}</div>
    </div>`;
  }
  const chart = win === 'd7'
    ? chartSlot(`ch-${source}`, u.daily, color, dayLabel, 1)
    : chartSlot(`ch-${source}`, u.hourly, color, hourLabel, 4);
  el.innerHTML = `
    <div class="us-top">
      <div class="us-av" style="--c:${color}"><img src="${avatarFor(source)}" alt="${NAMES[source]}"></div>
      <div style="min-width:0;flex:1">
        <div class="name">${NAMES[source]}</div>
        <div class="muted small">${u.models?.[0] ? esc(u.models[0].model) + ' · ' : ''}${ago(u.updatedAt)}</div>
      </div>
    </div>
    <div class="us-main">${gauge}</div>
    <div class="us-sub-stats">
      <div class="kv"><div class="v">${fmt(w.h5.tokens)}</div><div class="k">近 5 小时</div></div>
      <div class="kv"><div class="v">${fmt(w.d7.tokens)}</div><div class="k">近 7 天</div></div>
      <div class="kv"><div class="v">${fmt(w.today.cacheRead)}</div><div class="k">今日缓存</div></div>
    </div>
    <div class="us-chart-wrap">${chart}</div>`;
}

function renderUsagePage() {
  $('#usageWin')?.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.w === (settings.usageWin || 'h5')));
  renderUsageProvider('claude');
  renderUsageProvider('gemini');
}
$('#usageWin')?.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  settings.usageWin = b.dataset.w; saveSettings(); render();
});
$('#ovClaude')?.addEventListener('click', () => goTo(1));
$('#ovGemini')?.addEventListener('click', () => goTo(1));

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
const srcColor = s => `var(--${s === 'gemini' ? 'gemini' : 'claude'})`;

function sortedSessions() {
  return Object.values(state.sessions || {}).sort((a, b) =>
    (STATUS[a.status]?.order ?? 9) - (STATUS[b.status]?.order ?? 9) || b.updatedAt - a.updatedAt);
}

function activeSessions() {
  return sortedSessions().filter(s => ['attention', 'running'].includes(s.status));
}

function renderSessions() {
  const active = activeSessions();
  $('#sessions').innerHTML = active.length ? active.map(s => {
    const st = STATUS[s.status] || STATUS.running;
    const bits = [];
    if (s.status === 'running' && s.tool) bits.push(`正在用 ${esc(s.tool)}`);
    if (s.status === 'running' && s.turnStartedAt) bits.push(`已 ${dur(Date.now() - s.turnStartedAt)}`);
    if (s.model) bits.push(esc(s.model));
    if (s.contextPct != null) bits.push(`上下文 ${Math.round(s.contextPct)}%`);
    bits.push(ago(s.updatedAt));
    return `<div class="card session" data-key="${esc(s.key)}" style="--c:${st.c}"><div class="top"><i class="swatch" style="background:${srcColor(s.source)}"></i>
      <span class="proj">${esc(s.project || s.id)}</span><span class="pill ${esc(s.status)}">${st.icon} ${st.label}</span></div>
      ${s.status === 'attention' && s.note ? `<div class="note">${esc(s.note)}</div>` : ''}
      <div class="meta">${bits.join(' · ')}</div><div class="meta">${esc(s.device || '')}</div></div>`;
  }).join('') : '<div class="blank">当前没有进行中的任务<br><span class="small">只显示正在运行或需要你处理的会话</span></div>';

  $('#feed').innerHTML = (state.feed || []).slice(0, 15).map(f =>
    `<li><time>${hhmm(f.t)}</time><i class="swatch" style="background:${srcColor(f.source)}"></i>
      <span>${esc(f.project || NAMES[f.source] || '')} · ${esc(EVENT_LABEL[f.event] || f.event)}${f.tool ? ' ' + esc(f.tool) : ''}</span></li>`).join('')
    || '<li class="muted">暂无</li>';

  $('#ovSessions').innerHTML = active.slice(0, 3).map(s => {
    const st = STATUS[s.status];
    return `<div class="ov-sess" data-key="${esc(s.key)}"><span class="pill ${s.status}" style="margin:0">${st.icon} ${st.label}</span>
      <span class="p">${esc(s.project || s.id)}</span><span class="s">${s.status === 'running' && s.tool ? esc(s.tool) : ago(s.updatedAt)}</span></div>`;
  }).join('') || '<div class="muted small">当前空闲</div>';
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
  $('#alertOverlay').hidden = false;
}
function hideAlert(remember = false) {
  if (remember && alertSession && !alertPreview) dismissedAlerts.set(alertSession.key, alertSession.updatedAt);
  alertSession = null; alertPreview = false;
  $('#alertOverlay').hidden = true;
}
function checkAttentionAlert() {
  if (alertPreview) return;
  const s = activeSessions().find(x => x.status === 'attention');
  if (!s) { if (alertSession) hideAlert(false); return; }
  if (dismissedAlerts.get(s.key) === s.updatedAt) return;
  showAlert(s, false);
  if (chimedAlerts.get(s.key) !== s.updatedAt) {
    chimedAlerts.set(s.key, s.updatedAt);
    playAlertTone();
  }
}
$('#alertOpen')?.addEventListener('click', () => {
  const k = alertSession?.key;
  hideAlert(true);
  if (k) openDetail(k);
});
$('#alertDismiss')?.addEventListener('click', () => hideAlert(true));
$('#alertOverlay')?.addEventListener('click', e => { if (e.target === $('#alertOverlay')) hideAlert(true); });
$('#testAlert')?.addEventListener('click', () => {
  showAlert({ key: '__preview', source: 'claude', project: 'ai-dashboard', model: 'Claude', note: '示例：即将执行敏感命令或等待你的确认（点击「我知道了」关闭）', updatedAt: Date.now() }, true);
  playAlertTone();
});
document.addEventListener('pointerdown', () => {
  if (audioCtx?.state === 'suspended') audioCtx.resume().catch(() => {});
}, { passive: true });

// ===== 会话详情弹窗 =====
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
    body.innerHTML = msgs.length ? msgs.map(m => {
      const head = `<div class="msg-meta"><span>${m.role === 'user' ? '你' : esc(NAMES[s?.source] || 'AI')}</span>
        ${m.model ? `<span>${esc(m.model)}</span>` : ''}<span>${hhmm(m.t)}</span></div>`;
      const think = m.thinking ? `<details class="think"><summary>💭 思考过程（点击展开）</summary><pre>${esc(m.thinking)}</pre></details>` : '';
      const tools = m.tools?.length ? `<div class="msg-tools">${m.tools.map(t => `<span>⚙ ${esc(t)}</span>`).join('')}</div>` : '';
      const text = m.text ? `<div class="msg-text">${esc(m.text)}</div>` : '';
      return `<div class="msg ${m.role}">${head}${think}${tools}${text}</div>`;
    }).join('') : '<div class="blank">暂无对话详情<br><span class="small">下次 AI 触发新动作时会自动同步最近对话与思考过程</span></div>';
    if (!keepScroll || prevBottom) body.scrollTop = body.scrollHeight;
  } catch {
    if (detailKey === key && !keepScroll) body.innerHTML = '<div class="blank">加载失败</div>';
  }
}
function openDetail(key) {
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
  const card = e.target.closest('.session[data-key], .ov-sess[data-key]');
  if (card) { openDetail(card.dataset.key); return; }
  if (e.target === $('#detail') || e.target.closest('#detailClose')) closeDetail();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && detailKey) closeDetail(); });

function renderSettingsInfo() {
  const d = Object.entries(state.devices || {}).map(([k, t]) => `${esc(k)}（${ago(t)}）`).join('，');
  $('#devices').innerHTML = d ? `已连接的电脑：${d}` : '还没有电脑推送过数据。';
}

function render() {
  renderOverviewProvider('claude');
  renderOverviewProvider('gemini');
  renderUsagePage();
  renderSessions();
  renderSettingsInfo();
  requestAnimationFrame(() => { drawCharts(); document.dispatchEvent(new Event('aid:render')); });
}

// ===== 时钟、翻页、常亮 =====
function tick() {
  const now = new Date();
  $('#clock').textContent = hhmm(now);
  $('#date').textContent = now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
  const h = now.getHours();
  $('#dimmer').classList.toggle('on', settings.dimNight && (h >= 23 || h < 7));
}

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
  if (!settings.autoCycle || detailKey || alertSession || Date.now() - lastTouch < 60000 || Date.now() - lastCycle < every) return;
  lastCycle = Date.now();
  goTo((current + 1) % (pages.length - 1)); // 自动翻页不经过「设置」页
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

// ===== 设置页 =====
function buildSettings() {
  $('#themes').innerHTML = Object.entries(THEMES).map(([k, t]) =>
    `<button class="theme-btn ${k === settings.theme ? 'on' : ''} ${t.fx ? 'fx-' + t.fx : ''}" data-k="${k}" style="background-color:${t.bg};color:${t.text}">${t.name}${t.fx ? ' <span class="fx-tag">特效</span>' : ''}
      <div class="chips"><i style="background:${t.card};border:1px solid ${t.border}"></i><i style="background:${t.accent}"></i><i style="background:${(t.series || SERIES[t.mode]).gemini}"></i></div></button>`).join('');
  $('#themes').onclick = e => {
    const b = e.target.closest('.theme-btn'); if (!b) return;
    settings.theme = b.dataset.k; settings.accent = ''; saveSettings(); applyTheme(); buildSettings(); render();
  };
  const t = THEMES[settings.theme] || THEMES.night;
  $('#accent').value = settings.accent || t.accent;
  $('#accent').oninput = e => { settings.accent = e.target.value; saveSettings(); applyTheme(); };
  $('#accentReset').onclick = () => { settings.accent = ''; saveSettings(); applyTheme(); buildSettings(); };
  $('#scale').value = settings.scale;
  $('#scale').oninput = e => { settings.scale = Number(e.target.value); saveSettings(); applyTheme(); };
  for (const id of ['budgetClaude', 'budgetClaude7d', 'budgetGemini', 'budgetGemini7d', 'cycleSec']) {
    $('#' + id).value = settings[id];
    $('#' + id).onchange = e => { settings[id] = e.target.value; saveSettings(); render(); };
  }
  for (const id of ['wake', 'alertSound', 'autoCycle', 'dimNight']) {
    $('#' + id).checked = !!settings[id];
    $('#' + id).onchange = e => { settings[id] = e.target.checked; saveSettings(); updateWake(); tick(); };
  }
}
$('#logout').onclick = () => { localStorage.removeItem('aid_token'); location.reload(); };
$('#fullscreen').onclick = goLandscape;
if (NATIVE) {
  $('#fullscreen').closest('label').hidden = true; // App 本身就是全屏横屏
  $('#changeServer').hidden = false;
  $('#changeServer').onclick = () => NATIVE.openSetup();
}

// ===== 数据连接 =====
const tokenFromHash = new URLSearchParams(location.hash.slice(1)).get('token');
if (tokenFromHash) { localStorage.setItem('aid_token', tokenFromHash); history.replaceState(null, '', location.pathname); }
let token = localStorage.getItem('aid_token');

function setConn(kind, text) { $('#conn').className = 'conn ' + kind; $('#conn').title = text; }

let es = null;
function connect() {
  if (!token) { $('#login').hidden = false; return; }
  es?.close();
  es = new EventSource(`api/stream?token=${encodeURIComponent(token)}`);
  es.addEventListener('state', e => {
    state = JSON.parse(e.data);
    setConn('ok', '实时连接');
    render();
  });
  es.onerror = async () => {
    setConn('bad', '重连中');
    try {
      const r = await fetch(`api/state?token=${encodeURIComponent(token)}`);
      if (r.status === 401) { es.close(); localStorage.removeItem('aid_token'); token = null; $('#login').hidden = false; }
    } catch { /* 网络断开，EventSource 会自动重连 */ }
  };
}
$('#loginForm').onsubmit = e => {
  e.preventDefault();
  token = $('#tokenInput').value.trim();
  localStorage.setItem('aid_token', token);
  $('#login').hidden = true;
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
// 已安装为应用时，第一次点屏幕自动锁定横屏
document.addEventListener('pointerdown', () => {
  if (matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches) screen.orientation?.lock?.('landscape').catch(() => {});
}, { once: true });
requestAnimationFrame(() => {
  const saved = Number(localStorage.getItem('aid_page') || 0);
  pager.scrollTo({ left: saved * pager.clientWidth });
  onScroll();
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

#!/usr/bin/env node
// AI 看板中转服务：接收电脑推送的数据，再实时推给手机。零依赖，Node 18+。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { updateHistory } from './quota-history.mjs';
import { loadTrend, recordTrend, pruneTrend, trendByDay } from './quota-trend.mjs';
import { createRelay } from './relay.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
loadEnvFile(path.join(HERE, '.env'));

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const INGEST_TOKEN = process.env.INGEST_TOKEN || '';
const VIEW_TOKEN = process.env.VIEW_TOKEN || '';
const DATA_FILE = process.env.DATA_FILE || path.join(HERE, 'state.json');
const WEB_DIR = path.resolve(process.env.WEB_DIR || path.join(HERE, '..', 'web'));
const MAX_BODY = 512 * 1024;
const FEED_MAX = 60;
const RUNNING_TIMEOUT_MS = 5 * 60 * 1000;      // 5 分钟没动静，运行中自动转空闲
// 正在执行某个命令时（最后一个事件是 PreToolUse），要等命令跑完才有下一个事件。
// 跑训练、编译、测试经常超过 5 分钟，不能因此判成空闲；放宽到 3 小时。
const TOOL_RUNNING_TIMEOUT_MS = 3 * 60 * 60 * 1000;
const ATTENTION_TIMEOUT_MS = 15 * 60 * 1000;    // 15 分钟未处理，转空闲
// 短对话（<15 秒）完成后只保留 45 秒即回空闲；长任务（≥15 秒）完成后最多保留 10 分钟
const SHORT_DONE_MS = 45 * 1000;
const REVIEW_MAX_MS = 10 * 60 * 1000;
const DROP_AFTER_MS = 2 * 60 * 60 * 1000;       // 2 小时没动静的旧记录移除

if (!INGEST_TOKEN || !VIEW_TOKEN) {
  console.error('缺少 INGEST_TOKEN 或 VIEW_TOKEN，请先在 server/.env 里设置（见 .env.example）。');
  process.exit(1);
}

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

// ---------- 状态 ----------
let state = { sessions: {}, usage: {}, limits: {}, feed: [], devices: {}, settings: {} };
const transcripts = new Map(); // key -> 最近对话与思考（仅放内存，不落盘）
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
if (fs.existsSync(DATA_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!isObj(saved)) throw new Error('内容不是对象');
    // 类型不对的字段用默认值，其余照旧
    for (const k of Object.keys(state)) if (Array.isArray(state[k]) ? !Array.isArray(saved[k]) : !isObj(saved[k])) delete saved[k];
    state = { ...state, ...saved };
  } catch (err) {
    // 整个文件读不出来：先留一份，免得下次存盘把 30 天的记录直接盖掉
    let kept = '原文件没能备份';
    try { fs.copyFileSync(DATA_FILE, DATA_FILE + '.bad'); kept = '原文件已另存为 .bad'; } catch { }
    console.error(`读取 ${DATA_FILE} 失败（${err.message}），这次从空白开始；${kept}`);
  }
}
state.quotaTrend = loadTrend(state.quotaTrend); // 额度走势；旧文件没有这个字段，或字段坏了，都能启动

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(state), err => {
      if (!err) fs.rename(tmp, DATA_FILE, () => {});
    });
  }, 1000);
}

if (pruneTrend(state.quotaTrend)) persist();

const STATUS_BY_EVENT = {
  // Claude Code
  SessionStart: 'waiting', UserPromptSubmit: 'running', PreToolUse: 'running',
  PostToolUse: 'running', Notification: 'attention', Stop: 'done', SubagentStop: 'running',
  SessionEnd: 'ended', PreCompact: 'running',
  // Gemini CLI / Antigravity
  BeforeAgent: 'running', AfterAgent: 'done', BeforeTool: 'running', AfterTool: 'running',
  BeforeModel: 'running', AfterModel: 'running',
  PreInvocation: 'running', PostInvocation: 'running',
  // Claude Code 新版事件
  PermissionRequest: 'attention', StopFailure: 'attention', Interrupt: 'idle',
  PostToolUseFailure: 'running', SubagentStart: 'running',
};

const str = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : undefined);

const ATTENTION_NOTIFICATIONS = new Set([
  'permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input', 'quota_auto_resume_stale',
]);
function notificationNeedsYou(e) {
  if (e.notification_type) return ATTENTION_NOTIFICATIONS.has(e.notification_type);
  // 旧版 Claude Code 没有 notification_type：按文案判断，「等你输入」的空闲提醒不算
  return !/waiting for your input/i.test(String(e.message || ''));
}

// Tengen 的对话多带一份团队信息：几个帮手、各在做什么、检查和采用的结果。
// 只取认得的字段，长度和数量都有上限；shift 把电脑时间换算成服务器时间。
const TEAM_AGENTS = new Set(['claude', 'gemini', 'codex']);
const TEAM_STATES = new Set(['working', 'waiting', 'needs_you', 'done', 'error', 'stopped', 'idle']);
const TEAM_CHECKS = new Set(['running', 'passed', 'failed']);
function tengenInfo(v, shift) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const count = (n, max) => (Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : 0);
  return {
    lead: v.lead === true,
    total: count(v.total, 16),
    ask: count(v.ask, 16),
    helpers: (Array.isArray(v.helpers) ? v.helpers : []).slice(0, 16)
      .filter(h => h && TEAM_AGENTS.has(h.agent))
      .map(h => ({ name: str(h.name, 40), agent: h.agent, state: TEAM_STATES.has(h.state) ? h.state : 'idle', since: count(h.since, 8e15) ? count(h.since, 8e15) + shift : undefined })),
    check: TEAM_CHECKS.has(v.check) ? v.check : undefined,
    applied: v.applied === true,
    tokens: count(v.tokens, 1e13),
  };
}

// 判断事件先后：同一台电脑发来的事件，直接比电脑上产生的原始时间（srcTs，同一个时钟，不会乱序）。
// 不能用换算到服务器时钟后的时间比：换算用的「服务器收到时间 - 电脑发出时间」里混着这一批的网络耗时，
// 新建 HTTPS 连接的一批慢、复用连接的一批快，相差几百毫秒就会把紧跟在后面的事件（比如权限请求）误判成旧事件丢掉。
// ts（换算后的服务器时间）只用来显示和计时。
function applyEvent(e) {
  let now = Math.min(Date.now(), Number(e.ts) > 0 ? Number(e.ts) : Date.now());
  const source = str(e.source, 20) || 'unknown';
  const sid = str(e.session_id, 100) || `${source}-unknown`;
  const key = `${source}:${sid}`;
  const event = str(e.event, 40) || 'event';
  const s = state.sessions[key] || {
    key, source, id: sid, startedAt: now, events: 0,
  };
  const srcTime = Number(e.srcTs) > 0 ? Number(e.srcTs) : 0;
  const team = tengenInfo(e.tengen, srcTime && Number(e.ts) > 0 ? Number(e.ts) - srcTime : 0);
  if (event === 'TeamUpdate') { // 只更新团队信息，不影响状态、计时和提醒
    if (state.sessions[key] && team && !(srcTime && s.lastSrcTs && srcTime < s.lastSrcTs)) { s.tengen = team; if (srcTime) s.lastSrcTs = srcTime; }
    return;
  }
  s.device = str(e.device, 60) || s.device;
  s.cwd = str(e.cwd, 300) || s.cwd;
  s.project = s.cwd ? s.cwd.split(/[\\/]/).filter(Boolean).pop() : s.project;
  s.events += 1;
  if (e.model) s.model = str(e.model, 80);
  const srcTs = Number(e.srcTs) > 0 ? Number(e.srcTs) : 0;
  const device = str(e.device, 60) || '';
  const sameClock = srcTs && s.lastSrcTs && s.lastSrcDevice === device;
  // 比已处理的事件更早：只补充信息，不改状态
  const stale = sameClock ? srcTs < s.lastSrcTs : now < (s.updatedAt || 0);
  if (!stale) {
    if (srcTs) { s.lastSrcTs = srcTs; s.lastSrcDevice = device; }
    if (team) s.tengen = team;
    now = Math.max(now, s.updatedAt || 0); // 显示用的时间不倒退
    s.lastEvent = event;
    s.updatedAt = now;
    const wasRunning = s.status === 'running';
    const wasAttention = s.status === 'attention';
    let status = STATUS_BY_EVENT[event];
    // Notification 有很多种（登录成功、子任务完成、空闲提醒……），只有真正要你操作的才弹窗响铃
    if (event === 'Notification' && !notificationNeedsYou(e)) status = undefined;
    // AskUserQuestion / ask_question / Antigravity BypassSandbox 命令：需要用户批准或回答
    const asking = (event === 'PreToolUse' || event === 'BeforeTool') && (e.tool === 'AskUserQuestion' || e.tool === 'ask_question');
    const agyApprove = Boolean(e.needs_approval) && !asking;
    if (asking || agyApprove) status = 'attention';
    if (status) s.status = status;
    // 记下这次「需要处理」从什么时候开始：权限请求和随后的系统通知是同一次，手机只响一次
    if (s.status === 'attention' && !wasAttention) s.attentionSince = now;
    if (s.status !== 'attention') s.attentionSince = undefined;
    if (event === 'PreToolUse' || event === 'BeforeTool') s.toolStartedAt = now;
    if (e.prompt) s.prompt = str(e.prompt, 100);
    if (event === 'PreToolUse' || event === 'BeforeTool') {
      s.tool = str(e.tool, 80);
      s.action = str(e.action, 100) || s.tool;
    } else if (event === 'PostToolUse' && source === 'gemini' && (e.action || e.tool)) {
      s.tool = str(e.tool, 80);
      s.action = str(e.action, 100) || s.tool;
    } else if (event === 'PostToolUse' || event === 'AfterTool' || event === 'PreInvocation') {
      s.tool = undefined;
      s.action = '思考方案中…';
    }
    if (event === 'UserPromptSubmit' || event === 'BeforeAgent' || (event === 'PreInvocation' && !wasRunning)) {
      s.turnStartedAt = now;
      s.doneAt = undefined;
      s.turnDurationMs = undefined;
      s.action = '思考方案中…';
    }
    if (event === 'Stop' || event === 'AfterAgent') {
      s.tool = undefined;
      s.action = undefined;
      s.doneAt = now;
      s.turnDurationMs = s.turnStartedAt ? Math.max(0, now - s.turnStartedAt) : 0;
      if (e.reply) s.reply = str(e.reply, 140);
    }
    if (event === 'Interrupt' || event === 'StopFailure') { s.tool = undefined; s.action = undefined; }
    // 确认提示写清要批准什么：用采集器算好的具体动作（运行 xxx、修改 xxx），而不只是工具名。
    // 紧随其后的系统通知是通用文案，已经有更具体的说明时不覆盖。
    if (asking) s.note = str(e.action, 300) || '正在等你回答一个问题';
    else if (agyApprove) s.note = `等待你批准：${str(e.action, 200) || str(e.tool, 60) || '命令执行'}`;
    else if (event === 'Notification' && status) { if (!(wasAttention && s.noteSpecific)) s.note = str(e.message, 160); }
    else if (event === 'PermissionRequest') s.note = `等待你批准：${str(e.action, 200) || str(e.tool, 60) || '工具调用'}`;
    else if (event === 'StopFailure') s.note = str(e.message, 160) || '本轮出错中断';
    else if (s.status !== 'attention') s.note = undefined;
    s.noteSpecific = s.status === 'attention' && (asking || agyApprove || event === 'PermissionRequest' || (wasAttention && s.noteSpecific)) ? true : undefined;
  }
  if (!stale && Array.isArray(e.messages) && e.messages.length) {
    const cleaned = e.messages.slice(-24).map(m => ({
      role: m?.role === 'user' ? 'user' : m?.role === 'event' ? 'event' : 'assistant', // event：中断等提示，不是谁说的话
      t: Number(m?.t) || now,
      model: str(m?.model, 80),
      thinking: str(m?.thinking, 2000),
      text: str(m?.text, 2000),
      tools: Array.isArray(m?.tools) ? m.tools.slice(0, 8).map(t => str(t, 80)).filter(Boolean) : undefined,
    }));
    transcripts.set(key, cleaned);
    s.msgCount = cleaned.length;
  }
  state.sessions[key] = s;

  const item = { t: now, source, project: s.project, event, tool: str(e.tool, 80) };
  const at = state.feed.findIndex(f => f.t <= now);
  state.feed.splice(at < 0 ? state.feed.length : at, 0, item);
  state.feed.length = Math.min(state.feed.length, FEED_MAX);
}

// 额度：只在这次真的带了数据时才更新，避免新会话（还没收到回复时没有额度字段）把已有额度清空。
// receivedAt 只在收到真数据时刷新，看板按它判断每张额度卡片是否过期。
// error：采集器读取这个来源失败（令牌过期、接口变了等），带上可照着做的提示；之后一收到真数据就清掉。
function applyLimits(b) {
  const now = Date.now();
  const src = str(b.source, 20) || 'claude';
  const prev = state.limits[src] || {};
  const next = { ...prev };
  if (b.model) next.model = str(b.model, 80);
  const rl = b.limits?.rate_limits;
  const hasRl = !!(rl && typeof rl === 'object' && Object.keys(rl).length);
  const hasItems = Array.isArray(b.items) && b.items.length > 0;
  // 这份额度是什么时候读到的：电脑断网时排队的旧数据，补发上来时不能覆盖更新的数据，
  // 也不能写进历史（历史里出现更低的百分比会被当成窗口重置，把用完预测的历史清空）。
  // 换算时间里混着网络耗时，所以留 30 秒余量；超过 10 分钟的旧数据也不再当成当前额度。
  const dataAt = Number(b.ts) > 0 ? Math.min(now, Number(b.ts)) : now;
  const outdated = now - dataAt > 10 * 60_000 || (prev.dataAt && dataAt < prev.dataAt - 30_000);
  // 走势记的是「那天最高到过多少」，补发的旧读数也是真实读数，照样计入它自己那一天
  if (hasRl) recordTrend(state.quotaTrend, src, rl, dataAt, now);
  if (hasRl && !outdated) {
    next.rate_limits = { ...(prev.rate_limits || {}), ...rl };
    next.history = updateHistory(prev.history, rl, dataAt); // 看板据此估算多久用完
  }
  if (hasItems && !outdated) { next.items = b.items.slice(0, 12); next.plan = str(b.plan, 60); } // Antigravity 各组模型的额度
  if ((hasRl || hasItems) && !outdated) { next.receivedAt = now; next.dataAt = Math.max(dataAt, prev.dataAt || 0); delete next.error; }
  if (b.error && typeof b.error === 'object') {
    // 电脑时钟换算成服务器时钟
    const offset = Number(b.sentAt) > 0 ? now - Number(b.sentAt) : 0;
    const okAt = Number(b.error.lastOkAt) > 0 ? Math.min(now, Number(b.error.lastOkAt) + offset) : null;
    next.error = {
      code: str(b.error.code, 40) || 'error',
      hint: str(b.error.hint, 160) || '读取失败',
      at: now,
      since: prev.error?.since || now, // 从什么时候开始一直失败
      lastOkAt: okAt,
    };
  }
  state.limits[src] = next;
  if (b.session_id) {
    const s = state.sessions[`${src}:${b.session_id}`];
    if (s) {
      if (b.context_pct != null && !isNaN(b.context_pct)) s.contextPct = Number(b.context_pct);
      if (b.model) s.model = str(b.model, 80);
    }
  }
}

function prune() {
  const now = Date.now();
  let changed = false;
  for (const [k, s] of Object.entries(state.sessions)) {
    const age = now - s.updatedAt;
    const doneLimit = (s.turnDurationMs || 0) >= 15_000 ? REVIEW_MAX_MS : SHORT_DONE_MS;
    const reviewing = s.status === 'done' && now - (s.doneAt || s.updatedAt) <= doneLimit;
    if (s.id === 'connection-test' || (age > DROP_AFTER_MS && !reviewing)) { delete state.sessions[k]; transcripts.delete(k); changed = true; }
    else if (s.status === 'done' && !reviewing) { s.status = 'idle'; changed = true; }
    else if (s.status === 'running' && age > (s.lastEvent === 'PreToolUse' || s.lastEvent === 'BeforeTool' ? TOOL_RUNNING_TIMEOUT_MS : RUNNING_TIMEOUT_MS)) { s.status = 'idle'; changed = true; }
    else if (s.status === 'attention' && age > ATTENTION_TIMEOUT_MS) { s.status = 'idle'; changed = true; }
  }
  return changed;
}

function publicState() {
  prune();
  // feed（最近动态）手机端没有用到，不再随每次推送整份发出去
  // 额度走势有 30 天的量，只从 /api/quota-trend 读
  const { feed, quotaTrend, ...rest } = state;
  return { ...rest, serverTime: Date.now() };
}

// ---------- SSE ----------
const clients = new Set();
let pushTimer = null;
function broadcast() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    const payload = `event: state\ndata: ${JSON.stringify(publicState())}\n\n`;
    for (const res of clients) res.write(payload);
  }, 300);
}
// 心跳用真正的事件，手机端据此判断连接是否还活着（注释行浏览器收不到）
setInterval(() => { for (const res of clients) res.write(`event: ping\ndata: ${Date.now()}\n\n`); }, 20000);
setInterval(() => { if (prune()) broadcast(); }, 15000);
setInterval(() => { if (pruneTrend(state.quotaTrend)) persist(); }, 10 * 60_000); // 一直没有新推送时，过期的走势也要清掉

// ---------- HTTP ----------
function safeEq(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function bearer(req, url) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token');
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0, tooBig = false; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 8 * MAX_BODY) { req.destroy(); reject(new Error('too large')); return; } // 太离谱的直接断开
      if (size > MAX_BODY) { tooBig = true; chunks.length = 0; return; } // 读完再回 413，不直接断开
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) { reject(Object.assign(new Error('too large'), { status: 413 })); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg',
};
function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.resolve(WEB_DIR, '.' + p);
  if (!file.startsWith(WEB_DIR + path.sep)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': p === '/sw.js' || p === '/index.html' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(buf);
  });
}

const relay = createRelay();
setInterval(relay.sweep, 15_000);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/api/health') return send(res, 200, { ok: true });

    // 转交电脑和手机 App 之间的加密内容，见 relay.mjs。口令只认请求头，不认网址里的，免得留在代理的日志里
    if (p === '/api/relay/pc' || p === '/api/relay/phone') {
      const side = p.endsWith('pc') ? 'pc' : 'phone';
      if (!safeEq(bearer(req, new URL('http://x')), side === 'pc' ? INGEST_TOKEN : VIEW_TOKEN)) return send(res, 401, { error: 'unauthorized' });
      const body = req.method === 'POST' ? await readJson(req) : null;
      const [code, out] = await relay.handle(side, req.method, url.searchParams, body, res);
      if (!res.destroyed) send(res, code, out);
      return;
    }

    if (p.startsWith('/api/') && req.method === 'POST') {
      if (!safeEq(bearer(req, url), INGEST_TOKEN)) return send(res, 401, { error: 'unauthorized' });
      const body = await readJson(req);
      const device = str(body.device, 60);
      if (device) state.devices[device] = Date.now();
      if (p === '/api/batch') {
        // 电脑端队列批量补发：按产生时间排序，并把电脑时钟换算成服务器时钟
        const offset = Number(body.sentAt) > 0 ? Date.now() - Number(body.sentAt) : 0;
        const items = (Array.isArray(body.items) ? body.items.slice(0, 500) : [])
          .map(it => ({ device, ...it, srcTs: Number(it.ts) > 0 ? Number(it.ts) : 0, ts: Number(it.ts) > 0 ? Number(it.ts) + offset : Date.now() }))
          .sort((a, b) => a.ts - b.ts);
        for (const it of items) it.kind === 'limits' ? applyLimits(it) : applyEvent(it);
      } else if (p === '/api/event') applyEvent(body);
      else if (p === '/api/usage') {
        const src = str(body.source, 20);
        if (!src || typeof body.summary !== 'object') return send(res, 400, { error: 'bad usage' });
        state.usage[src] = { ...body.summary, device, receivedAt: Date.now() };
      } else if (p === '/api/limits') {
        applyLimits(body);
      } else if (p === '/api/settings') {
        if (!body || typeof body !== 'object') return send(res, 400, { error: 'bad settings' });
        const allowed = ['theme', 'accent', 'scale', 'budgetClaude', 'budgetClaude7d', 'budgetGemini', 'budgetGemini7d',
          'usageWin', 'alertSound', 'doneSound', 'quotaAlert', 'wake', 'autoCycle', 'cycleSec', 'dimNight'];
        const next = { ...(state.settings || {}) };
        for (const k of allowed) if (body[k] !== undefined) next[k] = body[k];
        next.updatedAt = Date.now();
        state.settings = next;
      } else return send(res, 404, { error: 'not found' });
      persist(); broadcast();
      return send(res, 200, { ok: true });
    }

    if (p === '/api/state') {
      if (!safeEq(bearer(req, url), VIEW_TOKEN)) return send(res, 401, { error: 'unauthorized' });
      return send(res, 200, publicState());
    }

    // 额度走势（只读）：?tz=Asia/Shanghai 是看的人的时区，决定一天从几点开始；不带就按服务器时区
    if (p === '/api/quota-trend' && req.method === 'GET') {
      if (!safeEq(bearer(req, url), VIEW_TOKEN)) return send(res, 401, { error: 'unauthorized' });
      const tz = url.searchParams.get('tz') || Intl.DateTimeFormat().resolvedOptions().timeZone;
      try { return send(res, 200, trendByDay(state.quotaTrend, tz)); }
      catch (err) { if (err instanceof RangeError) return send(res, 400, { error: 'bad tz' }); throw err; }
    }

    if (p === '/api/session') {
      if (!safeEq(bearer(req, url), VIEW_TOKEN)) return send(res, 401, { error: 'unauthorized' });
      const key = url.searchParams.get('key') || '';
      return send(res, 200, { session: state.sessions[key] || null, messages: transcripts.get(key) || [] });
    }

    if (p === '/api/stream') {
      if (!safeEq(bearer(req, url), VIEW_TOKEN)) return send(res, 401, { error: 'unauthorized' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      res.write(`retry: 5000\nevent: state\ndata: ${JSON.stringify(publicState())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (req.method === 'GET') return serveStatic(req, res, url);
    send(res, 405, { error: 'method not allowed' });
  } catch (err) {
    send(res, err.status || 400, { error: err.message });
  }
});

server.listen(PORT, HOST, () => console.log(`AI 看板中转服务已启动：http://${HOST}:${PORT}`));

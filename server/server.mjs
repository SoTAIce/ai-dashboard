#!/usr/bin/env node
// AI 看板中转服务：接收电脑推送的数据，再实时推给手机。零依赖，Node 18+。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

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
const RUNNING_TIMEOUT_MS = 5 * 60 * 1000;   // 5 分钟没动静，运行中自动转空闲
const ATTENTION_TIMEOUT_MS = 15 * 60 * 1000; // 15 分钟未处理，转空闲
const DONE_LINGER_MS = 60 * 1000;            // 本轮完成后展示 60 秒轻提醒，再退回空闲
const DROP_AFTER_MS = 2 * 60 * 60 * 1000;    // 2 小时后移除旧记录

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
try {
  state = { ...state, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
  state.settings ||= {};
} catch { /* 首次启动 */ }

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

const STATUS_BY_EVENT = {
  // Claude Code
  SessionStart: 'waiting', UserPromptSubmit: 'running', PreToolUse: 'running',
  PostToolUse: 'running', Notification: 'attention', Stop: 'done', SubagentStop: 'running',
  SessionEnd: 'ended', PreCompact: 'running',
  // Gemini CLI / Antigravity
  BeforeAgent: 'running', AfterAgent: 'done', BeforeTool: 'running', AfterTool: 'running',
  BeforeModel: 'running', AfterModel: 'running',
  PreInvocation: 'running', PostInvocation: 'running',
};

const str = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : undefined);

function applyEvent(e) {
  const now = Date.now();
  const source = str(e.source, 20) || 'unknown';
  const sid = str(e.session_id, 100) || `${source}-unknown`;
  const key = `${source}:${sid}`;
  const event = str(e.event, 40) || 'event';
  const s = state.sessions[key] || {
    key, source, id: sid, startedAt: now, events: 0,
  };
  s.device = str(e.device, 60) || s.device;
  s.cwd = str(e.cwd, 300) || s.cwd;
  s.project = s.cwd ? s.cwd.split(/[\\/]/).filter(Boolean).pop() : s.project;
  s.lastEvent = event;
  s.updatedAt = now;
  s.events += 1;
  const wasRunning = s.status === 'running';
  if (STATUS_BY_EVENT[event]) s.status = STATUS_BY_EVENT[event];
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
  if (event === 'Notification') s.note = str(e.message, 160);
  else if (s.status !== 'attention') s.note = undefined;
  if (e.model) s.model = str(e.model, 80);
  if (Array.isArray(e.messages) && e.messages.length) {
    const cleaned = e.messages.slice(-24).map(m => ({
      role: m?.role === 'user' ? 'user' : 'assistant',
      t: Number(m?.t) || now,
      model: str(m?.model, 80),
      thinking: str(m?.thinking, 2000),
      text: str(m?.text, 2000),
      tools: Array.isArray(m?.tools) ? m.tools.slice(0, 8).map(t => str(t, 60)).filter(Boolean) : undefined,
    }));
    transcripts.set(key, cleaned);
    s.msgCount = cleaned.length;
  }
  state.sessions[key] = s;

  state.feed.unshift({ t: now, source, project: s.project, event, tool: str(e.tool, 80) });
  state.feed.length = Math.min(state.feed.length, FEED_MAX);
}

function prune() {
  const now = Date.now();
  let changed = false;
  for (const [k, s] of Object.entries(state.sessions)) {
    const age = now - s.updatedAt;
    if (s.id === 'connection-test' || age > DROP_AFTER_MS) { delete state.sessions[k]; transcripts.delete(k); changed = true; }
    else if (s.status === 'done' && (now - (s.doneAt || s.updatedAt)) > DONE_LINGER_MS) { s.status = 'idle'; changed = true; }
    else if (s.status === 'running' && age > RUNNING_TIMEOUT_MS) { s.status = 'idle'; changed = true; }
    else if (s.status === 'attention' && age > ATTENTION_TIMEOUT_MS) { s.status = 'idle'; changed = true; }
  }
  return changed;
}

function publicState() {
  prune();
  return { ...state, serverTime: Date.now() };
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
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 25000);
setInterval(() => { if (prune()) broadcast(); }, 15000);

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
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/api/health') return send(res, 200, { ok: true });

    if (p.startsWith('/api/') && req.method === 'POST') {
      if (!safeEq(bearer(req, url), INGEST_TOKEN)) return send(res, 401, { error: 'unauthorized' });
      const body = await readJson(req);
      const device = str(body.device, 60);
      if (device) state.devices[device] = Date.now();
      if (p === '/api/event') applyEvent(body);
      else if (p === '/api/usage') {
        const src = str(body.source, 20);
        if (!src || typeof body.summary !== 'object') return send(res, 400, { error: 'bad usage' });
        state.usage[src] = { ...body.summary, device, receivedAt: Date.now() };
      } else if (p === '/api/limits') {
        const src = str(body.source, 20) || 'claude';
        state.limits[src] = { ...(body.limits || {}), model: str(body.model, 80), receivedAt: Date.now() };
        if (body.session_id) {
          const s = state.sessions[`${src}:${body.session_id}`];
          if (s) {
            if (body.context_pct != null) s.contextPct = Number(body.context_pct);
            if (body.model) s.model = str(body.model, 80);
          }
        }
      } else if (p === '/api/settings') {
        if (!body || typeof body !== 'object') return send(res, 400, { error: 'bad settings' });
        const allowed = ['theme', 'accent', 'scale', 'budgetClaude', 'budgetClaude7d', 'budgetGemini', 'budgetGemini7d',
          'usageWin', 'alertSound', 'doneSound', 'wake', 'autoCycle', 'cycleSec', 'dimNight'];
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
    send(res, 400, { error: err.message });
  }
});

server.listen(PORT, HOST, () => console.log(`AI 看板中转服务已启动：http://${HOST}:${PORT}`));

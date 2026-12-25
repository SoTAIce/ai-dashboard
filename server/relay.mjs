// 转交：电脑（Tengen）和手机 App 之间的加密内容从这里经过。
// 服务器没有密钥，看不懂也造不出内容；只放内存，不写进 state.json，也不写日志。
//
// 每次配对有自己的编号（pair）。电脑先用一个编号来取信，这个编号才算开通，手机不能自己开通。
// 电脑给手机的只留最新一份；手机给电脑的排队，电脑收到后带上 after 确认，才从队里删掉。
const PC_MAX = 256 * 1024, PHONE_MAX = 16 * 1024;
const QUEUE_MAX = 32;
const KEEP_MS = 60_000;     // 手机的消息过这么久没被取走就作废；电脑这么久没来，它放的内容也丢掉
const PAIRS_MAX = 8;
const WAIT_MAX = 25;        // 秒
const WAITERS_MAX = 4;

export function createRelay({ now = Date.now } = {}) {
  const pairs = new Map(); // pair -> { slot, queue, pcAt, pc: Set, phone: Set }
  let last = 0;
  const nextId = () => (last = Math.max(last + 1, now())); // 只会变大，服务器重启后也是

  function sweep() {
    for (const [id, p] of pairs) {
      p.queue = p.queue.filter(m => now() - m.at < KEEP_MS);
      if (now() - p.pcAt >= KEEP_MS && !p.pc.size) {
        for (const wake of p.phone) wake();
        pairs.delete(id);
      }
    }
  }
  function openPair(id) {
    let p = pairs.get(id);
    if (!p) {
      if (pairs.size >= PAIRS_MAX) pairs.delete([...pairs].sort((a, b) => a[1].pcAt - b[1].pcAt)[0][0]);
      pairs.set(id, p = { slot: null, queue: [], pcAt: 0, pc: new Set(), phone: new Set() });
    }
    p.pcAt = now();
    return p;
  }
  // 等到有东西可给、超时、对方断开，或者被同一方更新的请求挤掉
  function wait(waiters, seconds, res, ready) {
    if (ready() || !(seconds > 0)) return Promise.resolve();
    if (waiters.size >= WAITERS_MAX) waiters.values().next().value();
    return new Promise(resolve => {
      const wake = () => { clearTimeout(timer); waiters.delete(wake); res.off('close', wake); resolve(); };
      const timer = setTimeout(wake, Math.min(seconds, WAIT_MAX) * 1000);
      waiters.add(wake);
      res.on('close', wake); // 不能听 req：新版 Node 在请求读完时就触发它的 close
    });
  }
  const wakeAll = waiters => { for (const wake of [...waiters]) wake(); };

  // 返回 [状态码, 内容]。side 是 'pc' 或 'phone'，口令已经核对过
  async function handle(side, method, query, body, res) {
    sweep();
    const id = String(query.get('pair') || '');
    if (!/^[\w-]{16,40}$/.test(id)) return [400, { error: 'bad pair' }];
    const after = Number(query.get('after')) || 0, seconds = Number(query.get('wait')) || 0;
    if (method === 'POST') {
      const msg = body?.msg;
      const most = side === 'pc' ? PC_MAX : PHONE_MAX;
      if (!(msg === null && side === 'pc') && (!msg || typeof msg !== 'object' || Array.isArray(msg))) return [400, { error: 'bad message' }];
      const text = msg && JSON.stringify(msg);
      if (text && Buffer.byteLength(text) > most) return [413, { error: 'too large' }];
      if (side === 'pc') {
        const p = openPair(id);
        p.slot = text && { id: nextId(), text };
        wakeAll(p.phone);
        return [200, { ok: true }];
      }
      const p = pairs.get(id);
      if (!p) return [404, { error: 'unknown pair' }];
      if (p.queue.length >= QUEUE_MAX) return [429, { error: 'too many' }];
      p.queue.push({ id: nextId(), at: now(), text });
      wakeAll(p.pc);
      return [200, { ok: true }];
    }
    if (method !== 'GET') return [405, { error: 'method not allowed' }];
    if (side === 'pc') {
      const p = openPair(id);
      p.queue = p.queue.filter(m => m.id > after);
      await wait(p.pc, seconds, res, () => p.queue.length > 0);
      p.pcAt = now();
      return [200, { ok: true, slot: !!p.slot, msgs: p.queue.map(m => ({ id: m.id, msg: JSON.parse(m.text) })) }];
    }
    const p = pairs.get(id);
    if (!p) return [404, { error: 'unknown pair' }];
    await wait(p.phone, seconds, res, () => p.slot && p.slot.id > after);
    if (pairs.get(id) !== p) return [404, { error: 'unknown pair' }];
    const news = p.slot && p.slot.id > after;
    return [200, { ok: true, id: news ? p.slot.id : after, msg: news ? JSON.parse(p.slot.text) : null }];
  }
  return { handle, sweep, size: () => pairs.size, limits: { pc: PC_MAX, phone: PHONE_MAX } };
}

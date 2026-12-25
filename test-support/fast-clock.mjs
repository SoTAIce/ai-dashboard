// 测试用：用 --import 装进服务器进程。FAKE_NOW_FILE 里写着「现在」要往后拨多少毫秒；定时器快 200 倍。
import fs from 'node:fs';
const real = Date.now.bind(Date), file = process.env.FAKE_NOW_FILE;
Date.now = () => { let add = 0; try { add = Number(fs.readFileSync(file, 'utf8')) || 0; } catch { } return real() + add; };
const every = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...a) => every(fn, ms / 200, ...a);

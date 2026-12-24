// 测试专用：用 node --import 预先载入，把发往 Anthropic 的请求换成假的回答。
// 每次请求记一行到 FAKE_LOG；FAKE_ANSWER 是 { status, headers, body }。
import https from 'node:https';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';

https.request = (opts, cb) => {
  fs.appendFileSync(process.env.FAKE_LOG, `${opts.hostname}${opts.path}\n`);
  const { status, headers = {}, body = '' } = JSON.parse(process.env.FAKE_ANSWER);
  const req = new EventEmitter();
  req.end = () => setImmediate(() => {
    const res = Object.assign(new EventEmitter(), { statusCode: status, headers });
    cb(res);
    res.emit('data', Buffer.from(body));
    res.emit('end');
  });
  return req;
};

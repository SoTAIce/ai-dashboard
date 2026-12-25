// 手机 App 的加解密：和 Tengen 用同一组数据核对。需要 javac（没有时跳过）；不需要安卓 SDK。
// remote-vectors.json 是 tengen 仓库 internal/server/testdata/remote.json 的原样副本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const JAVA = path.join(ROOT, 'android/app/src/main/java/local/aidashboard');
const hasJava = spawnSync('javac', ['-version']).status === 0;

test('App 的配对和加解密与 Tengen 一致', { skip: !hasJava && '没有 javac' }, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'aid-java-'));
  try {
    const c = spawnSync('javac', ['-encoding', 'UTF-8', '-d', out, path.join(JAVA, 'RemoteCrypto.java'), path.join(ROOT, 'test-support/RemoteCheck.java')], { encoding: 'utf8' });
    assert.equal(c.status, 0, c.stderr);
    const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/remote-vectors.json'), 'utf8')), lines = [];
    for (const [k, x] of Object.entries(v)) if (typeof x === 'object') for (const [j, y] of Object.entries(x)) lines.push(`${k}.${j}=${y}`); else lines.push(`${k}=${x}`);
    const r = spawnSync('java', ['-cp', out, 'local.aidashboard.RemoteCheck'], { input: lines.join('\n') + '\n', encoding: 'utf8' });
    assert.match(r.stdout, /^ok \d+/m, r.stderr);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

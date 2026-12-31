import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { defaultBrowserFlow, sha16 } from '../src/browser.mjs';
import { parseArgs, runBatch } from '../login.mjs';
import { tempDir, writeAccountsCsv } from './helpers.mjs';

const EMAIL = 'warmup-test@example.test';
const PASSWORD = 'warmup-pw-123';

function startWarmupPages() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const html = (body) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    };
    if (url.pathname === '/warmup/login') {
      return html(`<!doctype html><html><head><title>Sign in - Google Accounts</title></head><body>
        <h1>Sign in</h1>
        <input id="identifierId" type="email" name="identifier" autocomplete="username">
        <button id="identifierNext" type="button">Next</button>
        <script>
          document.getElementById('identifierNext').onclick = () => {
            const email = document.getElementById('identifierId').value;
            location.href = '/warmup/pass?email=' + encodeURIComponent(email);
          };
        </script></body></html>`);
    }
    if (url.pathname === '/warmup/pass') {
      return html(`<!doctype html><html><head><title>Sign in - Google Accounts</title></head><body>
        <h1>Welcome</h1><div id="msg"></div>
        <input type="password" name="Passwd" id="Passwd" autocomplete="current-password">
        <button id="passwordNext" type="button">Next</button>
        <script>
          document.getElementById('passwordNext').onclick = () => {
            const pw = document.getElementById('Passwd').value;
            if (pw === ${JSON.stringify(PASSWORD)}) location.href = '/warmup/done';
            else document.getElementById('msg').textContent = 'Wrong password';
          };
        </script></body></html>`);
    }
    if (url.pathname === '/warmup/done') {
      return html('<!doctype html><html><head><title>My Account</title></head><body><h1>My Account</h1></body></html>');
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('--warmup 首登养号：真实 Chromium 普通登录 Google 页面，落到我的账号页算成功', async () => {
  const server = await startWarmupPages();
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = tempDir();
  try {
    const profileDir = path.join(dir, 'profiles', sha16(EMAIL));
    const res = await defaultBrowserFlow({
      url: '',
      warmup: true,
      warmupUrl: base + '/warmup/login',
      warmupSuccessRe: /\/warmup\/done$/,
      email: EMAIL,
      password: PASSWORD,
      profileDir,
      headless: true,
      channel: 'chromium',
      humanTimeoutMs: 5000,
      accountTimeoutMs: 20000,
    });
    assert.equal(res.status, 'warmup_ok', JSON.stringify(res));
    assert.ok(fs.existsSync(profileDir));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--warmup：不连看板，走 warmup 流程并记 warmup_ok；再跑 --warmup 跳过已成功的', async () => {
  const dir = tempDir();
  try {
    const accounts = writeAccountsCsv(dir, ['email', 'password'], [
      { email: EMAIL, password: PASSWORD },
    ]);
    const seen = [];
    const opts = parseArgs([
      '--accounts', accounts, '--state-dir', path.join(dir, 'state'),
      '--warmup', '--min-delay', '0', '--max-delay', '0',
    ]);
    assert.equal(opts.warmup, true);
    const out = [];
    const res = await runBatch(opts, {
      write: (l) => out.push(l),
      browserFlow: async (o) => {
        seen.push({ warmup: o.warmup, url: o.url, email: o.email });
        return { status: 'warmup_ok' };
      },
    });
    assert.deepEqual(seen, [{ warmup: true, url: '', email: EMAIL }]);
    assert.equal(res.counts.warmup_ok, 1);
    assert.ok(out.join('\n').includes('首登养号完成'), out.join('\n'));
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'ledger.json'), 'utf8'));
    assert.equal(ledger[EMAIL].status, 'warmup_ok');

    let calls = 0;
    const out2 = [];
    const res2 = await runBatch(opts, {
      write: (l) => out2.push(l),
      browserFlow: async () => { calls += 1; return { status: 'warmup_ok' }; },
    });
    assert.equal(calls, 0, 'warmup_ok 不应再起浏览器');
    assert.equal(res2.results, undefined);
    assert.ok(out2.join('\n').includes('已首登成功'), out2.join('\n'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('冷却：失败的账号默认 24 小时内不重跑，--force 或把间隔调小才重试', async () => {
  const dir = tempDir();
  try {
    const accounts = writeAccountsCsv(dir, ['email', 'password'], [
      { email: EMAIL, password: PASSWORD },
    ]);
    const base = ['--accounts', accounts, '--state-dir', path.join(dir, 'state'), '--warmup', '--min-delay', '0', '--max-delay', '0'];
    let calls = 0;
    const flow = async () => { calls += 1; return { status: 'failed', reason: 'account_timeout' }; };
    await runBatch(parseArgs(base), { write: () => {}, browserFlow: flow });
    assert.equal(calls, 1);

    const out = [];
    const res2 = await runBatch(parseArgs(base), { write: (l) => out.push(l), browserFlow: flow });
    assert.equal(calls, 1, '冷却期内不应再起浏览器');
    assert.equal(res2.results, undefined);
    assert.ok(out.join('\n').includes('不足 24 小时'), out.join('\n'));

    const res3 = await runBatch(parseArgs([...base, '--force']), { write: () => {}, browserFlow: flow });
    assert.equal(calls, 2, '--force 应强制重试');
    assert.equal(res3.results[0].status, 'failed');

    const res4 = await runBatch(parseArgs([...base, '--min-retry-hours', '0']), { write: () => {}, browserFlow: flow });
    assert.equal(calls, 3, '间隔设为 0 应允许立即重试');
    assert.equal(res4.results[0].status, 'failed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

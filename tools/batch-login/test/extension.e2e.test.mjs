import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { startProxyRelay } from '../src/relay.mjs';
import { extensionBrowserFlow, findChrome } from '../src/extension.mjs';
import { sha16 } from '../src/browser.mjs';
import { totpCode } from '../src/totp.mjs';
import { tempDir } from './helpers.mjs';

const EMAIL = 'warmup-ext@example.test';
const PASSWORD = 'warmup-pw-123';

function startEchoServer() {
  const server = net.createServer((sock) => {
    sock.on('data', (d) => sock.write(d));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// 带 Basic 认证的假上游代理：只认 user:secret，CONNECT 后真连目标
function startUpstreamProxy(expectedAuth) {
  const server = http.createServer((req, res) => {
    if (req.headers['proxy-authorization'] !== expectedAuth) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="test"' });
      res.end();
      return;
    }
    res.writeHead(200);
    res.end('plain-ok');
  });
  server.on('connect', (req, clientSocket, head) => {
    if (req.headers['proxy-authorization'] !== expectedAuth) {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\n\r\n');
      return;
    }
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('本地代理中转：补上 Proxy-Authorization 后 CONNECT 隧道可用，认证不对则失败', async () => {
  const goodAuth = 'Basic ' + Buffer.from('user:secret').toString('base64');
  const echo = await startEchoServer();
  const proxy = await startUpstreamProxy(goodAuth);
  const echoPort = echo.address().port;
  const proxyPort = proxy.address().port;
  const relay = await startProxyRelay(`http://user:secret@127.0.0.1:${proxyPort}`);
  try {
    const tunneled = await new Promise((resolve, reject) => {
      const c = net.connect(relay.port, '127.0.0.1', () => {
        c.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
      });
      let buf = Buffer.alloc(0);
      let sent = false;
      c.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (!sent && buf.includes('\r\n\r\n')) {
          sent = true;
          const idx = buf.indexOf('\r\n\r\n') + 4;
          assert.match(buf.subarray(0, idx).toString(), /^HTTP\/1\.1 200/);
          c.write('ping');
        } else if (sent && buf.subarray(buf.indexOf('\r\n\r\n') + 4).toString().includes('ping')) {
          c.end();
          resolve(true);
        }
      });
      c.on('error', reject);
    });
    assert.equal(tunneled, true);

    const badRelay = await startProxyRelay(`http://user:wrong@127.0.0.1:${proxyPort}`);
    const status = await new Promise((resolve) => {
      const c = net.connect(badRelay.port, '127.0.0.1', () => {
        c.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
      });
      let buf = '';
      c.on('data', (d) => {
        buf += d;
        if (buf.includes('\r\n\r\n')) {
          c.end();
          resolve(buf.split('\r\n')[0]);
        }
      });
    });
    assert.match(status, /407/);
    await badRelay.close();
  } finally {
    await relay.close();
    proxy.close();
    echo.close();
  }
});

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

test('扩展驱动：真实 Chrome + 登录助手扩展在页面内填表，落到我的账号页算 warmup_ok', { skip: !findChrome() && '本机没有 Google Chrome' }, async () => {
  const server = await startWarmupPages();
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = tempDir();
  try {
    const profileDir = path.join(dir, 'profiles', sha16(EMAIL));
    const res = await extensionBrowserFlow({
      url: '',
      warmup: true,
      warmupUrl: base + '/warmup/login',
      warmupSuccessRe: /\/warmup\/done$/,
      email: EMAIL,
      password: PASSWORD,
      profileDir,
      humanTimeoutMs: 5000,
      accountTimeoutMs: 30000,
    });
    assert.equal(res.status, 'warmup_ok', JSON.stringify(res));
    assert.ok(fs.existsSync(profileDir));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// RFC 6238 测试向量用的 base32 密钥（非真实账号）
const TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

function startTotpPages(secret) {
  const seen = { choiceClicked: 0, codesTried: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const html = (body) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    };
    if (url.pathname === '/warmup/login') {
      return html(`<!doctype html><html><body>
        <input id="identifierId" type="email" name="identifier" autocomplete="username">
        <button id="identifierNext" type="button">Next</button>
        <script>
          document.getElementById('identifierNext').onclick = () => {
            location.href = '/warmup/pass?email=' + encodeURIComponent(document.getElementById('identifierId').value);
          };
        </script></body></html>`);
    }
    if (url.pathname === '/warmup/pass') {
      return html(`<!doctype html><html><body><div id="msg"></div>
        <input type="password" name="Passwd" id="Passwd" autocomplete="current-password">
        <button id="passwordNext" type="button">Next</button>
        <script>
          document.getElementById('passwordNext').onclick = () => {
            if (document.getElementById('Passwd').value === ${JSON.stringify(PASSWORD)}) location.href = '/warmup/totpchoice';
            else document.getElementById('msg').textContent = 'Wrong password';
          };
        </script></body></html>`);
    }
    // 两步验证方式选择页：一列可选方式，其中一项是「验证器 App」
    if (url.pathname === '/warmup/totpchoice') {
      return html(`<!doctype html><html><body><h1>Verify it's you</h1>
        <ul>
          <li><button type="button" id="sms">Text message</button></li>
          <li><button type="button" id="auth">Authenticator app</button></li>
        </ul>
        <script>
          document.getElementById('auth').onclick = () => {
            fetch('/warmup/ping?choice=1').finally(() => { location.href = '/warmup/totp'; });
          };
        </script></body></html>`);
    }
    // 验证码输入页：只接受本机按同一密钥算出的 6 位码（容一个时间窗）
    if (url.pathname === '/warmup/totp') {
      return html(`<!doctype html><html><body><div id="msg"></div>
        <input id="totpPin" name="totpPin" type="tel" autocomplete="one-time-code">
        <button id="totpNext" type="button">Next</button>
        <script>
          document.getElementById('totpNext').onclick = async () => {
            const code = document.getElementById('totpPin').value;
            await fetch('/warmup/check?code=' + encodeURIComponent(code));
            const r = await fetch('/warmup/check?peek=1');
            const { ok } = await r.json();
            if (ok) location.href = '/warmup/done';
            else document.getElementById('msg').textContent = 'Wrong code';
          };
        </script></body></html>`);
    }
    if (url.pathname === '/warmup/ping') {
      seen.choiceClicked += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"ok":true}');
    }
    if (url.pathname === '/warmup/check') {
      if (url.searchParams.get('code')) {
        const code = url.searchParams.get('code');
        seen.codesTried.push(code);
        const now = Date.now();
        // 允许当前和相邻两个时间窗的码（测试跑过窗口边界时不误判）
        seen.ok = [totpCode(secret, { at: now - 30000 }), totpCode(secret, { at: now }), totpCode(secret, { at: now + 30000 })].includes(code);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: !!seen.ok }));
    }
    if (url.pathname === '/warmup/done') {
      return html('<!doctype html><html><body><h1>My Account</h1></body></html>');
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(Object.assign(server, { seen }))));
}

test('扩展驱动：选中「验证器 App」→ 本机按密钥算 6 位码填入提交 → warmup_ok', { skip: !findChrome() && '本机没有 Google Chrome' }, async () => {
  const server = await startTotpPages(TOTP_SECRET);
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = tempDir();
  const logs = [];
  try {
    const profileDir = path.join(dir, 'profiles', sha16(EMAIL));
    const res = await extensionBrowserFlow({
      url: '',
      warmup: true,
      warmupUrl: base + '/warmup/login',
      warmupSuccessRe: /\/warmup\/done$/,
      email: EMAIL,
      password: PASSWORD,
      totpSecret: TOTP_SECRET,
      profileDir,
      humanTimeoutMs: 5000,
      accountTimeoutMs: 45000,
      log: (_level, _email, msg) => logs.push(msg),
    });
    assert.equal(res.status, 'warmup_ok', JSON.stringify(res) + ' ' + logs.join(' | '));
    assert.equal(server.seen.choiceClicked, 1, '应点击验证器 App 选项');
    assert.equal(server.seen.codesTried.length, 1, '应只提交一次验证码');
    assert.match(server.seen.codesTried[0], /^\d{6}$/);
    assert.ok(logs.some((l) => l.includes('已选择验证方式')), logs.join(' | '));
    assert.ok(logs.some((l) => l.includes('已填写两步验证码')), logs.join(' | '));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 登录通过 2FA 后 Google 常弹 passkey 注册 speedbump：页面顶部有账号块（data-email），
// 选项是「Create a passkey」和「Not now」。脚本要跳过它，不能把账号块当账号选择点。
function startSpeedbumpPages(secret) {
  const seen = { skipped: 0, missed: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const html = (body) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    };
    const step = (next) => html(`<!doctype html><html><body>
      <input id="identifierId" type="email"><button id="identifierNext" type="button">Next</button>
      <script>document.getElementById('identifierNext').onclick=()=>{location.href='/warmup/${next}'}</script></body></html>`);
    if (url.pathname === '/warmup/login') return step('pass');
    if (url.pathname === '/warmup/pass') {
      return html(`<!doctype html><html><body>
        <input type="password" id="Passwd" name="Passwd">
        <button id="passwordNext" type="button">Next</button>
        <script>document.getElementById('passwordNext').onclick=()=>{if(document.getElementById('Passwd').value===${JSON.stringify(PASSWORD)})location.href='/warmup/totp'}</script></body></html>`);
    }
    if (url.pathname === '/warmup/totp') {
      return html(`<!doctype html><html><body>
        <input id="totpPin" name="totpPin" type="tel" autocomplete="one-time-code">
        <button id="totpNext" type="button">Next</button>
        <script>
          const expect=${JSON.stringify(totpCode(secret))};
          document.getElementById('totpNext').onclick=()=>{
            const v=document.getElementById('totpPin').value;
            if (v===expect) location.href='/warmup/speedbump/passkeyenrollment';
          };
        </script></body></html>`);
    }
    // passkey 注册提示页：带账号块和两个按钮
    if (url.pathname === '/warmup/speedbump/passkeyenrollment') {
      return html(`<!doctype html><html><body>
        <div data-email="${EMAIL}" class="account-chip"><span>${EMAIL}</span></div>
        <h1>Create a passkey for your Google Account?</h1>
        <button type="button" id="create">Create a passkey</button>
        <button type="button" id="later">Not now</button>
        <script>
          document.getElementById('create').onclick=()=>{fetch('/warmup/ping?missed=1')};
          document.getElementById('later').onclick=async()=>{await fetch('/warmup/ping?skipped=1');location.href='/warmup/done'};
        </script></body></html>`);
    }
    if (url.pathname === '/warmup/ping') {
      if (url.searchParams.get('skipped')) seen.skipped += 1;
      else seen.missed += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"ok":true}');
    }
    if (url.pathname === '/warmup/done') return html('<!doctype html><html><body><h1>My Account</h1></body></html>');
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(Object.assign(server, { seen }))));
}

test('扩展驱动：passkey 注册提示页点「Not now」继续，不误点账号块 → warmup_ok', { skip: !findChrome() && '本机没有 Google Chrome' }, async () => {
  const server = await startSpeedbumpPages(TOTP_SECRET);
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = tempDir();
  const logs = [];
  try {
    const profileDir = path.join(dir, 'profiles', sha16(EMAIL));
    const res = await extensionBrowserFlow({
      url: '',
      warmup: true,
      warmupUrl: base + '/warmup/login',
      warmupSuccessRe: /\/warmup\/done$/,
      email: EMAIL,
      password: PASSWORD,
      totpSecret: TOTP_SECRET,
      profileDir,
      humanTimeoutMs: 5000,
      accountTimeoutMs: 45000,
      log: (_level, _email, msg) => logs.push(msg),
    });
    assert.equal(res.status, 'warmup_ok', JSON.stringify(res) + ' ' + logs.join(' | '));
    assert.equal(server.seen.skipped, 1, '应点 Not now');
    assert.equal(server.seen.missed, 0, '不应点 Create a passkey');
    assert.ok(logs.some((l) => l.includes('已跳过提示页')), logs.join(' | '));
    assert.ok(!logs.some((l) => l.includes('已选择账号')), '不应把账号块当账号选择: ' + logs.join(' | '));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 正式 OAuth 带 login_hint 时，Google 会把邮箱预填在 identifier 框里，只剩点「下一步」。
function startPrefilledPages() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const html = (body) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    };
    if (url.pathname === '/warmup/loginpre') {
      return html(`<!doctype html><html><body>
        <input id="identifierId" type="email" value="${EMAIL}">
        <button id="identifierNext" type="button">Next</button>
        <script>
          document.getElementById('identifierNext').onclick=()=>{location.href='/warmup/pass'};
        </script></body></html>`);
    }
    if (url.pathname === '/warmup/pass') {
      return html(`<!doctype html><html><body>
        <input type="password" id="Passwd" name="Passwd">
        <button id="passwordNext" type="button">Next</button>
        <script>
          document.getElementById('passwordNext').onclick=()=>{if(document.getElementById('Passwd').value===${JSON.stringify(PASSWORD)})location.href='/warmup/done'};
        </script></body></html>`);
    }
    if (url.pathname === '/warmup/done') return html('<!doctype html><html><body><h1>My Account</h1></body></html>');
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('扩展驱动：identifier 页邮箱已预填时点下一步继续 → warmup_ok', { skip: !findChrome() && '本机没有 Google Chrome' }, async () => {
  const server = await startPrefilledPages();
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = tempDir();
  const logs = [];
  try {
    const profileDir = path.join(dir, 'profiles', sha16(EMAIL));
    const res = await extensionBrowserFlow({
      url: '',
      warmup: true,
      warmupUrl: base + '/warmup/loginpre',
      warmupSuccessRe: /\/warmup\/done$/,
      email: EMAIL,
      password: PASSWORD,
      profileDir,
      humanTimeoutMs: 5000,
      accountTimeoutMs: 30000,
      log: (_level, _email, msg) => logs.push(msg),
    });
    assert.equal(res.status, 'warmup_ok', JSON.stringify(res) + ' ' + logs.join(' | '));
    assert.ok(logs.some((l) => l.includes('邮箱已预填')), logs.join(' | '));
    assert.ok(!logs.some((l) => l.includes('已填写邮箱')), '不应重复填写预填的邮箱: ' + logs.join(' | '));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 正式 OAuth 授权页：Google 新版「这是你下载的应用吗」页只有 Cancel 和 Sign in 两个按钮
function startOauthConsentPages() {
  const seen = { signedIn: 0, cancelled: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const html = (body) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    };
    if (url.pathname === '/warmup/signin/oauth/v3/firstparty/nativeapp') {
      return html(`<!doctype html><html><body>
        <h1>Make sure that you downloaded this app from Google</h1>
        <p>Sign in to Google Antigravity</p>
        <button type="button" id="cancel">Cancel</button>
        <button type="button" id="signin">Sign in</button>
        <script>
          document.getElementById('cancel').onclick=()=>{fetch('/warmup/ping?cancelled=1')};
          document.getElementById('signin').onclick=async()=>{await fetch('/warmup/ping?signedin=1');location.href='/warmup/done'};
        </script></body></html>`);
    }
    if (url.pathname === '/warmup/ping') {
      if (url.searchParams.get('signedin')) seen.signedIn += 1;
      else seen.cancelled += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"ok":true}');
    }
    if (url.pathname === '/warmup/done') return html('<!doctype html><html><body><h1>My Account</h1></body></html>');
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(Object.assign(server, { seen }))));
}

test('扩展驱动：OAuth 新版授权页点「Sign in」继续 → warmup_ok', { skip: !findChrome() && '本机没有 Google Chrome' }, async () => {
  const server = await startOauthConsentPages();
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = tempDir();
  const logs = [];
  try {
    const profileDir = path.join(dir, 'profiles', sha16(EMAIL));
    const res = await extensionBrowserFlow({
      url: '',
      warmup: true,
      warmupUrl: base + '/warmup/signin/oauth/v3/firstparty/nativeapp',
      warmupSuccessRe: /\/warmup\/done$/,
      email: EMAIL,
      password: PASSWORD,
      profileDir,
      humanTimeoutMs: 5000,
      accountTimeoutMs: 30000,
      log: (_level, _email, msg) => logs.push(msg),
    });
    assert.equal(res.status, 'warmup_ok', JSON.stringify(res) + ' ' + logs.join(' | '));
    assert.equal(server.seen.signedIn, 1);
    assert.equal(server.seen.cancelled, 0);
    assert.ok(logs.some((l) => l.includes('已点击授权同意')), logs.join(' | '));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

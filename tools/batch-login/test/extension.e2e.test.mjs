import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { startProxyRelay } from '../src/relay.mjs';
import { extensionBrowserFlow, findChrome } from '../src/extension.mjs';
import { sha16 } from '../src/browser.mjs';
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

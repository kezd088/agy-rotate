// 扩展驱动登录：直接用本机真实 Chrome + 自写的 MV3 登录助手扩展在页面内填表，
// 不用 Playwright/CDP 驱动登录页（Google 会把自动化驱动的浏览器判为不安全并拒绝登录）。
// 带认证的出口代理走本地中转补 Proxy-Authorization；遇验证码/两步验证停下等本人。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startProxyRelay } from './relay.mjs';
import { totpCode, totpRemainingMs } from './totp.mjs';
import { WARMUP_URL, WARMUP_SUCCESS_RE, parseProxy, sanitizeUrl } from './browser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_SRC = path.resolve(__dirname, '..', 'extension');

function playwrightCacheRoots() {
  const roots = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) roots.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  if (process.platform === 'darwin') roots.push(path.join(process.env.HOME || '', 'Library', 'Caches', 'ms-playwright'));
  else if (process.platform === 'win32') roots.push(path.join(process.env.LOCALAPPDATA || '', 'ms-playwright'));
  else roots.push(path.join(process.env.HOME || '', '.cache', 'ms-playwright'));
  return roots;
}

// Playwright 安装的 Chrome for Testing：能命令行加载扩展，且不是商店版 Chrome（159 起商店版明确忽略 --load-extension）。
function findChromeForTesting() {
  const rel = {
    darwin: ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
    linux: ['chrome-linux64', 'chrome'],
    win32: ['chrome-win64', 'chrome.exe'],
  }[process.platform];
  if (!rel) return '';
  const hits = [];
  for (const root of playwrightCacheRoots()) {
    let dirs = [];
    try { dirs = fs.readdirSync(root); } catch { continue; }
    for (const d of dirs) {
      if (!/^chromium-\d+$/.test(d)) continue;
      const p = path.join(root, d, ...rel);
      if (fs.existsSync(p)) hits.push({ ver: Number(d.split('-')[1]), p });
    }
  }
  hits.sort((a, b) => b.ver - a.ver);
  const candidate = hits[0]?.p || '';
  // Playwright 在 Linux 上的目录名有时是 chrome-linux
  if (!candidate && process.platform === 'linux') {
    for (const root of playwrightCacheRoots()) {
      let dirs = [];
      try { dirs = fs.readdirSync(root); } catch { continue; }
      for (const d of dirs) {
        if (!/^chromium-\d+$/.test(d)) continue;
        const p = path.join(root, d, 'chrome-linux', 'chrome');
        if (fs.existsSync(p)) hits.push({ ver: Number(d.split('-')[1]), p });
      }
    }
    hits.sort((a, b) => b.ver - a.ver);
    if (hits[0]?.p) return hits[0].p;
  }
  return candidate;
}

export function findChrome(explicit = '') {
  const candidates = explicit
    ? [explicit]
    : [
        // 优先能加载命令行扩展的 Chrome for Testing；商店版 Chrome 作为兜底
        findChromeForTesting(),
        ...(process.platform === 'darwin'
          ? [
              '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
              path.join(process.env.HOME || '', 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
            ]
          : process.platform === 'win32'
            ? [
                path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
                path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
              ]
            : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']),
      ];
  return candidates.find((p) => p && fs.existsSync(p)) || '';
}

function killStaleProfileChrome(profileDir) {
  if (process.platform === 'win32') return;
  try {
    const out = execFileSync('pgrep', ['-f', `user-data-dir=${profileDir}`], { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      const pid = Number(line.trim());
      if (pid && pid !== process.pid) {
        try { process.kill(pid, 'SIGTERM'); } catch { /* 忽略 */ }
      }
    }
  } catch {
    // 没有残留进程
  }
}

function clearProfileLocks(profileDir) {
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { fs.rmSync(path.join(profileDir, name), { force: true }); } catch { /* 忽略 */ }
  }
}

async function stopChrome(child) {
  if (!child || child.exitCode !== null) return;
  const kill = (sig) => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch {
      try { child.kill(sig); } catch { /* 忽略 */ }
    }
  };
  kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 3000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
  });
  if (child.exitCode === null) kill('SIGKILL');
}

function viewSummary(view, withText) {
  const parts = [];
  if (view.choices && view.choices.length) parts.push(`可见按钮/链接: ${view.choices.slice(0, 14).join(' | ')}`);
  if (view.inputs && view.inputs.length) parts.push(`可见输入框: ${view.inputs.slice(0, 8).join(' ')}`);
  if (withText && view.text) parts.push(`正文: ${view.text}`);
  return parts.join('；') || '(无)';
}

function startControlServer({ token, email, password, totpSecret, warmup, warmupSuccessRe, onEvent, onJob }) {
  let active = true;
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.searchParams.get('token') !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (req.method === 'GET' && u.pathname === '/job') {
      onJob();
      const payload = {
        active,
        email,
        ...(active ? { password, totp: !!totpSecret, warmup, warmupSuccessPattern: warmupSuccessRe.source } : {}),
      };
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(payload));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/totp') {
      // 两步验证页要 6 位码时现算一个（等同手机验证器）；last 是刚提交过的码时等下一轮再给
      if (!totpSecret) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      try {
        let code = totpCode(totpSecret);
        if (u.searchParams.get('last') === code) {
          await new Promise((r) => setTimeout(r, totpRemainingMs() + 400));
          code = totpCode(totpSecret);
        }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ code, remainingMs: totpRemainingMs() }));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String((e && e.message) || e) }));
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/event') {
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 4096) req.destroy();
      });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* 忽略 */ }
        onEvent(data);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        deactivate: () => { active = false; },
        close: () =>
          new Promise((r) => {
            try { server.closeAllConnections?.(); } catch { /* 忽略 */ }
            server.close(() => r());
          }),
      });
    });
  });
}

/**
 * 扩展驱动登录的浏览器流程，返回值与 defaultBrowserFlow 一致（callback 时多带 loginState）。
 */
export async function extensionBrowserFlow(opts) {
  const {
    url, email, password, totpSecret = '', proxyUrl = '', profileDir,
    humanTimeoutMs = 600000, accountTimeoutMs = 300000,
    log = () => {}, signal,
    warmup = false, warmupUrl = WARMUP_URL, warmupSuccessRe = WARMUP_SUCCESS_RE,
    loginCheck,
    chromePath,
  } = opts;

  const chrome = findChrome(chromePath);
  if (!chrome) return { status: 'failed', reason: '找不到本机 Google Chrome' };

  const startUrl = warmup ? warmupUrl : url;
  if (!startUrl) return { status: 'failed', reason: '缺少登录地址' };

  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(24).toString('hex');
  const events = [];
  let jobSeen = false;
  const control = await startControlServer({
    token,
    email: email || '',
    password: password || '',
    totpSecret: totpSecret || '',
    warmup: !!warmup,
    warmupSuccessRe,
    onEvent: (ev) => events.push(ev),
    onJob: () => {
      if (!jobSeen) {
        jobSeen = true;
        log('browser', email, '登录助手扩展已连接');
      }
    },
  });

  let relay = null;
  let child = null;
  const extDir = path.join(profileDir, 'extension');
  try {
    let proxyArg = '';
    if (proxyUrl) {
      parseProxy(proxyUrl, 'http://127.0.0.1'); // 校验格式
      relay = await startProxyRelay(proxyUrl);
      proxyArg = `http://127.0.0.1:${relay.port}`;
    }

    fs.rmSync(extDir, { recursive: true, force: true });
    fs.cpSync(EXT_SRC, extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'config.js'),
      `self.__AGY_CONTROL__ = ${JSON.stringify({ base: `http://127.0.0.1:${control.port}`, token })};\n`,
      { mode: 0o600 },
    );

    killStaleProfileChrome(profileDir);
    clearProfileLocks(profileDir);

    const args = [
      `--user-data-dir=${profileDir}`,
      `--load-extension=${extDir}`,
      `--disable-extensions-except=${extDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      // macOS 上不给 mock keychain 会卡在钥匙串授权，网络服务起不来（页面一直空白）
      '--use-mock-keychain',
      '--password-store=basic',
      '--start-maximized',
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
      // Chrome 137+ 默认忽略命令行 --load-extension，这里显式放开；同时关掉会话恢复弹窗
      '--disable-features=InfiniteSessionRestore,DisableLoadExtensionCommandLineSwitch',
      // 出口代理走 HTTP/2 访问 Google 会挂起，固定用 HTTP/1.1
      '--disable-http2',
      '--disable-quic',
      '--lang=en-US',
      ...(proxyArg ? [`--proxy-server=${proxyArg}`] : []),
      startUrl,
    ];
    child = spawn(chrome, args, {
      stdio: process.env.AGY_CHROME_DEBUG === '1' ? ['ignore', 'ignore', 'inherit'] : 'ignore',
      detached: process.platform !== 'win32',
    });
    let exited = false;
    child.on('exit', () => { exited = true; });
    child.on('error', () => { exited = true; });

    let challengeActive = false;
    let challengeNotified = false;
    let accountDeadline = Date.now() + accountTimeoutMs;
    let humanDeadline = 0;
    let lastLoginPoll = 0;

    while (true) {
      if (signal?.aborted) return { status: 'interrupted', reason: '收到中断' };

      while (events.length > 0) {
        const ev = events.shift();
        const type = String(ev.type || '');
        if (type === 'failed') {
          return { status: 'failed', reason: String(ev.reason || 'login_failed') };
        }
        if (type === 'warmup_ok' && warmup) {
          log('success', email, '首登完成（普通登录 Google 正常）');
          return { status: 'warmup_ok' };
        }
        if (type === 'challenge') {
          challengeActive = true;
          if (!challengeNotified) {
            challengeNotified = true;
            humanDeadline = Date.now() + humanTimeoutMs;
            log('human', email, '需要本人在这台机器的浏览器窗口里完成验证，完成后工具会自动继续');
            if (ev.url) log('browser', email, `当前页面: ${sanitizeUrl(ev.url)}`);
            if (ev.view) log('browser', email, `页面线索: ${viewSummary(ev.view, !!process.env.AGY_CHROME_DEBUG)}`);
          }
          continue;
        }
        if (type === 'filled_email') log('browser', email, '已填写邮箱');
        else if (type === 'filled_password') log('browser', email, '已填写密码');
        else if (type === 'consent_clicked') log('browser', email, '已点击授权同意');
        else if (type === 'chooser_clicked') log('browser', email, '已选择账号');
        else if (type === 'filled_totp') log('browser', email, '已填写两步验证码（本机按密钥计算）');
        else if (type === 'totp_choice_clicked') log('browser', email, `已选择验证方式: ${String(ev.reason || '验证器')}`);
        else if (type === 'resumed' && challengeActive) {
          challengeActive = false;
          challengeNotified = false;
          accountDeadline = Date.now() + accountTimeoutMs;
          log('human', email, '本人已完成验证，继续自动流程');
        }
      }

      if (exited) return { status: 'failed', reason: '浏览器已关闭' };

      if (loginCheck && !warmup) {
        const now = Date.now();
        if (now - lastLoginPoll > 1000) {
          lastLoginPoll = now;
          try {
            const st = await loginCheck();
            if (st && (st.done || st.error)) return { status: 'callback', loginState: st };
          } catch {
            // 看板暂时连不上，下一轮再查
          }
        }
      }

      if (challengeActive && Date.now() > humanDeadline) {
        return { status: 'needs_human', reason: '等待本人完成验证超时' };
      }
      if (!challengeActive && Date.now() > accountDeadline) {
        return { status: 'failed', reason: 'account_timeout' };
      }
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(t);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const t = setTimeout(done, 250);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  } finally {
    control.deactivate();
    await stopChrome(child);
    await control.close();
    if (relay) await relay.close();
    try { fs.rmSync(extDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

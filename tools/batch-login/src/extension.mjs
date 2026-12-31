// 扩展驱动登录：直接用本机真实 Google Chrome + 自写的 MV3 登录助手扩展在页面内填表，
// 不用 Playwright/CDP 驱动登录页（Google 会把自动化驱动的浏览器判为不安全并拒绝登录）。
// 真 Chrome 159 起命令行 --load-extension 已被忽略，改为在账号 profile 里预置「未打包扩展」
// 登记（chrome-seed/ 三个文件，来自一次手动在 chrome://extensions 加载扩展后的空白 profile），
// 每次开新 profile 前把种子抄进去，Chrome 启动即自动加载并启用本扩展。
// 带认证的出口代理走本地中转补 Proxy-Authorization；遇验证码/设备确认停下等本人。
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
// 扩展 background 里写死的本机控制端口（固定端口才能不靠改写扩展目录里的配置）
export const CONTROL_PORT = 43917;
const CHROME_SEED_DIR = path.resolve(__dirname, '..', 'chrome-seed');
const SEED_FILES = ['Local State', path.join('Default', 'Preferences'), path.join('Default', 'Secure Preferences')];

// 未打包扩展的 ID 规则：扩展绝对路径 sha256 前 32 位十六进制，0-f 依次映射到 a-p
export function extensionIdForPath(dir) {
  const hex = crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 32);
  return hex.replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
}

export function findChrome(explicit = '') {
  const candidates = explicit
    ? [explicit]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          path.join(process.env.HOME || '', 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
        ]
      : process.platform === 'win32'
        ? [
            path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
            path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
  return candidates.find((p) => p && fs.existsSync(p)) || '';
}

function profileHasExtension(profileDir, extId) {
  try {
    const sp = JSON.parse(fs.readFileSync(path.join(profileDir, 'Default', 'Secure Preferences'), 'utf8'));
    const e = sp?.extensions?.settings?.[extId];
    return !!(e && path.resolve(e.path || '') === EXT_SRC && (!e.disable_reasons || e.disable_reasons.length === 0));
  } catch {
    return false;
  }
}

// 新 profile 或还没登记本扩展的 profile：抄入种子，让真 Chrome 启动时自动加载扩展
function seedProfile(profileDir, extId) {
  if (profileHasExtension(profileDir, extId)) return;
  const missing = SEED_FILES.filter((f) => !fs.existsSync(path.join(CHROME_SEED_DIR, f)));
  if (missing.length) throw new Error(`缺少扩展种子文件: ${missing.join(', ')}（目录 ${CHROME_SEED_DIR}）`);
  for (const f of SEED_FILES) {
    const dest = path.join(profileDir, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(CHROME_SEED_DIR, f), dest);
  }
}

function killStaleProfileChrome(profileDir) {
  if (process.platform === 'win32') return;
  const findPids = () => {
    try {
      return execFileSync('pgrep', ['-f', `user-data-dir=${profileDir}`], { encoding: 'utf8' })
        .split('\n')
        .map((l) => Number(l.trim()))
        .filter((pid) => pid && pid !== process.pid);
    } catch {
      return []; // 没有残留进程
    }
  };
  const pids = findPids();
  if (!pids.length) return;
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* 忽略 */ } }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!findPids().length) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  for (const pid of findPids()) { try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ } }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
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

function startControlServer({ expectedId, email, password, totpSecret, warmup, warmupSuccessRe, onEvent, onJob }) {
  let active = true;
  const expectedOrigin = `chrome-extension://${expectedId}`;
  const server = http.createServer(async (req, res) => {
    // 扩展 service worker 的 GET 不带 Origin，统一认扩展自定义请求头（普通网页跨源带不上这个头）；
    // 有 Origin 时也必须是本扩展来源。
    const origin = req.headers.origin;
    const allowed = req.headers['x-agy-extension'] === expectedId && (!origin || origin === expectedOrigin);
    if (!allowed) {
      if (process.env.AGY_CHROME_DEBUG) console.error(`[ctrl] 拒绝来源: header=${req.headers['x-agy-extension']} origin=${origin}（期望 ${expectedId}）`);
      res.writeHead(403);
      res.end();
      return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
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
    server.once('error', (e) => {
      if (e && e.code === 'EADDRINUSE') reject(new Error(`控制端口 ${CONTROL_PORT} 被占用：可能另一个登录进程正在跑，等它结束再试`));
      else reject(e);
    });
    server.listen(CONTROL_PORT, '127.0.0.1', () => {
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

  const chrome = findChrome(chromePath || process.env.AGY_CHROME_PATH || '');
  if (!chrome) return { status: 'failed', reason: '找不到本机 Google Chrome' };

  const startUrl = warmup ? warmupUrl : url;
  if (!startUrl) return { status: 'failed', reason: '缺少登录地址' };

  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const extId = extensionIdForPath(EXT_SRC);
  try {
    seedProfile(profileDir, extId);
  } catch (e) {
    return { status: 'failed', reason: String((e && e.message) || e) };
  }

  const events = [];
  let jobSeen = false;
  const control = await startControlServer({
    expectedId: extId,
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
  }).catch((e) => ({ error: e }));

  if (!control || control.error) {
    return { status: 'failed', reason: String((control && control.error && control.error.message) || control.error || '控制服务启动失败') };
  }

  let relay = null;
  let child = null;
  try {
    let proxyArg = '';
    if (proxyUrl) {
      parseProxy(proxyUrl, 'http://127.0.0.1'); // 校验格式
      relay = await startProxyRelay(proxyUrl);
      proxyArg = `http://127.0.0.1:${relay.port}`;
    }

    killStaleProfileChrome(profileDir);
    clearProfileLocks(profileDir);

    const args = [
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      // macOS 上不给 mock keychain 会卡在钥匙串授权，网络服务起不来（页面一直空白）
      '--use-mock-keychain',
      '--password-store=basic',
      '--start-maximized',
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
      // 关掉会话恢复弹窗（扩展由 profile 登记加载，不再依赖已被移除的 --load-extension）
      '--disable-features=InfiniteSessionRestore',
      // 出口代理走 HTTP/2 访问 Google 会挂起，固定用 HTTP/1.1
      '--disable-http2',
      '--disable-quic',
      '--lang=en-US',
      ...(proxyArg ? [`--proxy-server=${proxyArg}`] : []),
      startUrl,
    ];
    const launchedAt = Date.now();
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
    let warnedNoExt = false;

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
        else if (type === 'email_prefilled') log('browser', email, '邮箱已预填，已点下一步');
        else if (type === 'filled_password') log('browser', email, '已填写密码');
        else if (type === 'consent_clicked') log('browser', email, '已点击授权同意');
        else if (type === 'chooser_clicked') log('browser', email, '已选择账号');
        else if (type === 'filled_totp') log('browser', email, '已填写两步验证码（本机按密钥计算）');
        else if (type === 'totp_choice_clicked') log('browser', email, `已选择验证方式: ${String(ev.reason || '验证器')}`);
        else if (type === 'speedbump_skipped') log('browser', email, `已跳过提示页: ${String(ev.reason || '跳过')}`);
        else if (type === 'resumed' && challengeActive) {
          challengeActive = false;
          challengeNotified = false;
          accountDeadline = Date.now() + accountTimeoutMs;
          log('human', email, '本人已完成验证，继续自动流程');
        }
      }

      if (exited) return { status: 'failed', reason: '浏览器已关闭' };

      if (!jobSeen && !warnedNoExt && Date.now() - launchedAt > 20000) {
        warnedNoExt = true;
        log('warn', email, '扩展 20 秒未连接：确认本机 Chrome 能加载 chrome-seed 登记的扩展（扩展目录位置变动后需重新生成种子）');
      }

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
  }
}

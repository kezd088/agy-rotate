#!/usr/bin/env node
// agy 账号批量登录工具：驱动 Playwright Chromium 走完 Google OAuth 授权，令牌只由 agy-rotate 自己接收。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadAccountsFile, loadProxiesFile } from './src/csv.mjs';
import { Ledger, ensureStateDir } from './src/ledger.mjs';
import { AgyClient } from './src/client.mjs';
import { assignProxies, proxyLabel } from './src/proxy.mjs';
import { defaultBrowserFlow, redact, secretList, sha16 } from './src/browser.mjs';
import { extensionBrowserFlow } from './src/extension.mjs';

const __filename = fileURLToPath(import.meta.url);

export const DEFAULT_STATE_DIR = path.join(os.homedir(), '.config', 'agy-pool', 'batch-login');

export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

const HELP = `用法: node tools/batch-login/login.mjs --accounts <csv> [选项]

选项:
  --accounts <path>             账号 CSV（必填）：email,password,recovery_email,note[,proxy_url][,totp_secret]
  --server <url>                agy-rotate 看板地址（默认 http://127.0.0.1:18120）
  --admin-password-file <path>  管理员密码文件；或环境变量 AGY_ROTATE_ADMIN_PASSWORD
  --state-dir <path>            状态目录（默认 ~/.config/agy-pool/batch-login）
  --concurrency <n>             并发账号数 1-3（默认 1；extension 引擎只能 1）
  --only <email,...>            只处理这些邮箱
  --human-timeout <秒>          等本人完成验证的时长（默认 600）
  --account-timeout <秒>        单账号自动流程超时（默认 300）
  --min-delay <秒> --max-delay <秒>  账号间随机间隔（默认 5 / 15）
  --screenshots                 失败/需人工时保存截图（密码框内容会先清空）
  --dry-run                     只检查 CSV 和连接，不开浏览器
  --proxies <path>              代理表（每行一个 http(s)://user:pass@host:port），一个账号固定用一条，数量要够；CSV 的 proxy_url 列优先
  --proxy <url>                 全局代理；也交给入池接口，多个账号共用同一出口会被看板拒绝
  --headless                    无头模式（默认 headed，便于本人接管验证码）
  --engine <extension|playwright>  登录驱动（默认 extension：本机真实 Chrome + 登录助手扩展在页面内填表，不用 CDP 驱动登录；playwright 为旧方式）
  --channel <auto|chrome|chromium>  playwright 驱动的浏览器内核（默认 auto）
  --warmup                      首登养号：不连看板、不走 OAuth，用同一 profile 和代理直接登录 accounts.google.com
  --resume                      默认开启：跳过 success 和已 warmup_ok 的（warmup 模式），重试 needs_human / failed / pending
  --min-retry-hours <小时>      同一账号两次真实登录尝试的最小间隔（默认 24；防止频繁登录伤账号权重）
  --force                       忽略最小间隔限制，强制重试（确认要试才加）
  -h, --help                    显示帮助
`;

export function parseArgs(argv) {
  const opts = {
    accounts: '',
    server: 'http://127.0.0.1:18120',
    adminPasswordFile: '',
    stateDir: DEFAULT_STATE_DIR,
    concurrency: 1,
    only: [],
    humanTimeout: 600,
    accountTimeout: 300,
    minDelay: 5,
    maxDelay: 15,
    screenshots: false,
    dryRun: false,
    proxy: '',
    proxies: '',
    headless: false,
    engine: 'extension',
    channel: 'auto',
    warmup: false,
    force: false,
    minRetryHours: 24,
    help: false,
  };
  const takesValue = new Set([
    'accounts', 'server', 'admin-password-file', 'state-dir', 'concurrency', 'only',
    'human-timeout', 'account-timeout', 'min-delay', 'max-delay', 'proxy', 'proxies', 'engine', 'channel',
    'min-retry-hours',
  ]);
  const bools = new Set(['screenshots', 'dry-run', 'headless', 'warmup', 'resume', 'retry-failed', 'force', 'help', 'h']);
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    if (!arg.startsWith('--') && arg !== '-h') throw new Error(`未知参数: ${arg}`);
    let val;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      val = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const name = arg === '-h' ? 'h' : arg.slice(2);
    if (bools.has(name)) {
      if (val !== undefined) throw new Error(`${arg} 不接受值`);
      if (name === 'help' || name === 'h') opts.help = true;
      else if (name === 'screenshots') opts.screenshots = true;
      else if (name === 'dry-run') opts.dryRun = true;
      else if (name === 'headless') opts.headless = true;
      else if (name === 'warmup') opts.warmup = true;
      else if (name === 'force') opts.force = true;
    } else if (takesValue.has(name)) {
      if (val === undefined) {
        if (i + 1 >= argv.length) throw new Error(`${arg} 缺少值`);
        val = argv[++i];
      }
      switch (name) {
        case 'accounts': opts.accounts = val; break;
        case 'server': opts.server = val; break;
        case 'admin-password-file': opts.adminPasswordFile = val; break;
        case 'state-dir': opts.stateDir = val; break;
        case 'concurrency': opts.concurrency = Number(val); break;
        case 'only': opts.only = val.split(',').map((s) => s.trim()).filter(Boolean); break;
        case 'human-timeout': opts.humanTimeout = Number(val); break;
        case 'account-timeout': opts.accountTimeout = Number(val); break;
        case 'min-delay': opts.minDelay = Number(val); break;
        case 'max-delay': opts.maxDelay = Number(val); break;
        case 'proxy': opts.proxy = val; break;
        case 'proxies': opts.proxies = val; break;
        case 'engine': opts.engine = val; break;
        case 'channel': opts.channel = val; break;
        case 'min-retry-hours': opts.minRetryHours = Number(val); break;
      }
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (opts.help) return opts;
  if (!opts.accounts) throw new Error('缺少 --accounts <csv>');
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 3) {
    throw new Error('--concurrency 必须是 1 到 3 的整数');
  }
  for (const k of ['humanTimeout', 'accountTimeout']) {
    if (!Number.isFinite(opts[k]) || opts[k] <= 0) throw new Error(`--${k === 'humanTimeout' ? 'human-timeout' : 'account-timeout'} 必须是正数`);
  }
  if (!['extension', 'playwright'].includes(opts.engine)) {
    throw new Error('--engine 只能是 extension 或 playwright');
  }
  if (opts.engine === 'extension' && opts.concurrency > 1) {
    throw new Error('--engine extension 一次只能跑一个账号（--concurrency 1）：登录助手扩展共用固定控制端口');
  }
  if (!Number.isFinite(opts.minRetryHours) || opts.minRetryHours < 0) {
    throw new Error('--min-retry-hours 不能为负');
  }
  if (!['auto', 'chrome', 'chromium'].includes(opts.channel)) {
    throw new Error('--channel 只能是 auto、chrome 或 chromium');
  }
  if (!Number.isFinite(opts.minDelay) || opts.minDelay < 0) throw new Error('--min-delay 不能为负');
  if (!Number.isFinite(opts.maxDelay) || opts.maxDelay < opts.minDelay) throw new Error('--max-delay 不能小于 --min-delay');
  opts.stateDir = expandHome(opts.stateDir);
  opts.adminPasswordFile = expandHome(opts.adminPasswordFile);
  opts.proxies = expandHome(opts.proxies);
  return opts;
}

export function makeLogger({ secrets = [], write = (line) => process.stdout.write(line + '\n') } = {}) {
  const log = (level, email, message) => {
    const safeMsg = redact(message, secrets);
    write(`[${level}] ${email}: ${safeMsg}`);
  };
  return log;
}

function readAdminPassword(opts, env = process.env) {
  if (opts.adminPasswordFile) {
    const p = expandHome(opts.adminPasswordFile);
    try {
      return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').trim();
    } catch {
      throw new Error('读取管理员密码文件失败');
    }
  }
  return (env.AGY_ROTATE_ADMIN_PASSWORD || '').trim();
}

function randomDelayMs(minSec, maxSec) {
  if (maxSec <= 0) return 0;
  const min = Math.max(0, minSec);
  const span = Math.max(0, maxSec - min);
  return Math.round((min + Math.random() * span) * 1000);
}

/** 轮询 /api/login/{state} 直到 done 或超时。 */
async function waitLoginDone(client, state, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) return { done: false, error: 'interrupted' };
    let st;
    try {
      st = await client.loginStatus(state);
    } catch (err) {
      return { done: false, error: err.message || '查询登录结果失败' };
    }
    if (st.done) return st;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 500);
      signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });
  }
  return { done: false, error: '等待服务端完成授权超时' };
}

export async function processAccount(row, ctx) {
  const { opts, ledger, client, log, browserFlow, signal, activeContexts, globalProxy, proxyByEmail, proxyHashByEmail } = ctx;
  const email = row.email;
  const prev = ledger.get(email);
  const attempts = (prev?.attempts || 0) + 1;
  // 这个账号这次登录用的代理：浏览器和交给入池接口的是同一条，成功后随账号存进账号池
  const proxyUrl = row.proxyUrl || proxyByEmail?.get(email) || globalProxy || '';
  const proxyHashValue = proxyHashByEmail?.get(email) || '';
  ledger.set(email, {
    status: 'running', reason: '', attempts, lastRun: new Date().toISOString(),
    ...(proxyHashValue ? { proxyHash: proxyHashValue } : {}),
  });

  let session = null;
  if (!opts.warmup) {
    if (proxyUrl) log('info', email, `使用代理 ${proxyLabel(proxyUrl)}`);
    try {
      session = await client.startLogin(email, row.note || '', proxyUrl);
    } catch (err) {
      ledger.set(email, { status: 'failed', reason: redact(err.message || '创建登录会话失败', ctx.secrets) });
      log('failed', email, '创建登录会话失败');
      return { email, status: 'failed' };
    }
  }

  const profileDir = path.join(opts.stateDir, 'profiles', sha16(email));
  const screenshotDir = path.join(opts.stateDir, 'screenshots');
  const flow = browserFlow || (opts.engine === 'playwright' ? defaultBrowserFlow : extensionBrowserFlow);
  let result;
  try {
    result = await flow({
      url: session?.url || '',
      warmup: opts.warmup,
      email,
      password: row.password,
      totpSecret: row.totpSecret || '',
      proxyUrl,
      serverUrl: opts.server,
      profileDir,
      headless: opts.headless,
      channel: opts.channel,
      humanTimeoutMs: opts.humanTimeout * 1000,
      accountTimeoutMs: opts.accountTimeout * 1000,
      screenshots: opts.screenshots,
      screenshotDir,
      log,
      signal,
      registerContext: (c) => activeContexts.add(c),
      loginCheck: session ? () => client.loginStatus(session.state) : null,
    });
  } catch (err) {
    result = { status: 'failed', reason: `${err?.name || 'Error'}: ${err?.message || String(err)}` };
  }

  if (result.status === 'interrupted' || signal?.aborted) {
    ledger.set(email, { status: 'failed', reason: 'interrupted' });
    log('failed', email, '已中断');
    return { email, status: 'failed' };
  }

  if (result.status === 'warmup_ok') {
    ledger.set(email, { status: 'warmup_ok', reason: '' });
    log('success', email, '首登养号完成（普通登录 Google 正常）');
    return { email, status: 'warmup_ok' };
  }

  if (result.status === 'callback') {
    const st = result.loginState || await waitLoginDone(client, session.state, opts.accountTimeout * 1000, signal);
    if (signal?.aborted) {
      ledger.set(email, { status: 'failed', reason: 'interrupted' });
      return { email, status: 'failed' };
    }
    if (st.error) {
      const reason = redact(st.error, ctx.secrets);
      ledger.set(email, { status: 'failed', reason });
      log('failed', email, `授权失败: ${reason}`);
      return { email, status: 'failed' };
    }
    if (st.done && st.account) {
      const acc = {
        email: st.account.email || email,
        status: st.account.status || '',
        hasValidationUrl: Boolean(st.account.validationUrl),
      };
      ledger.set(email, { status: 'success', reason: '', account: acc });
      log('success', email, `已加入账号池（status=${acc.status}${acc.hasValidationUrl ? '，有验证链接' : ''}）`);
      return { email, status: 'success' };
    }
    const reason = redact(st.error || '服务端返回结果缺少 account', ctx.secrets);
    ledger.set(email, { status: 'failed', reason });
    log('failed', email, reason);
    return { email, status: 'failed' };
  }

  if (result.status === 'needs_human') {
    const reason = redact(result.reason || '需要本人处理验证', ctx.secrets);
    ledger.set(email, { status: 'needs_human', reason });
    log('needs_human', email, reason);
    return { email, status: 'needs_human' };
  }

  const reason = redact(result.reason || '登录失败', ctx.secrets);
  ledger.set(email, { status: 'failed', reason });
  log('failed', email, reason);
  return { email, status: 'failed' };
}

export async function runBatch(opts, { browserFlow, env = process.env, write = (l) => process.stdout.write(l + '\n'), signal: externalSignal, client: clientOverride } = {}) {
  const { rows: allRows, warnings } = loadAccountsFile(opts.accounts);
  const warningsOut = [...warnings];
  let proxyList = [];
  if (opts.proxies) {
    const loaded = loadProxiesFile(opts.proxies);
    proxyList = loaded.proxies;
    warningsOut.push(...loaded.warnings);
  }
  ensureStateDir(opts.stateDir);

  const globalSecrets = [];
  const adminPassword = readAdminPassword(opts, env);
  if (adminPassword) globalSecrets.push(adminPassword);
  if (opts.proxy) {
    try {
      const u = new URL(opts.proxy);
      if (u.password) globalSecrets.push(decodeURIComponent(u.password));
      if (u.username) globalSecrets.push(decodeURIComponent(u.username));
    } catch { /* 下面 parseProxy 会报 */ }
  }
  for (const r of allRows) globalSecrets.push(...secretList({ password: r.password, proxyUrl: r.proxyUrl, totpSecret: r.totpSecret }));
  for (const p of proxyList) globalSecrets.push(...secretList({ proxyUrl: p }));
  const ledger = new Ledger(opts.stateDir);
  // 每个账号固定一条代理：代理表按 ledger 里记的哈希复用，同一个出口不能给两个账号；不够或重复直接报错
  const { proxies: proxyByEmail, hashes: proxyHashByEmail } = assignProxies({
    rows: allRows, proxyList, ledger, globalProxy: opts.proxy,
  });

  const log = makeLogger({ secrets: globalSecrets, write });
  for (const w of warningsOut) write(`[warn] ${redact(w, globalSecrets)}`);

  let rows = allRows;
  if (opts.only.length > 0) {
    const wanted = new Set(opts.only.map((e) => e.toLowerCase()));
    rows = allRows.filter((r) => wanted.has(r.email.toLowerCase()));
    for (const w of wanted) {
      if (!rows.some((r) => r.email.toLowerCase() === w)) write(`[warn] --only 里的邮箱不在 CSV 中: ${w}`);
    }
  }
  const emails = rows.map((r) => r.email);
  const sum = ledger.summary(emails);
  write(`汇总: 成功 ${sum.success} / 需人工 ${sum.needs_human} / 失败 ${sum.failed} / 待处理 ${sum.pending + (sum.running || 0)}`);

  const client = opts.warmup ? null : (clientOverride || new AgyClient({ serverUrl: opts.server, adminPassword, log }));
  if (opts.warmup) {
    if (opts.dryRun) {
      write(`首登养号模式（不连看板），共 ${rows.length} 个账号，dry-run 不打开浏览器`);
      return { dryRun: true, mode: 'warmup', counts: ledger.summary(emails) };
    }
  } else {
    const mode = await client.connect();
    if (opts.dryRun) {
      write(`连接正常（${opts.server}，${mode === 'admin' ? '管理员登录模式' : '本机免登录模式'}），共 ${rows.length} 个账号，dry-run 不打开浏览器`);
      return { dryRun: true, mode, counts: ledger.summary(emails) };
    }
  }

  const candidates = [];
  const minRetryMs = opts.minRetryHours * 3600 * 1000;
  for (const r of rows) {
    const prev = ledger.get(r.email);
    if (prev?.status === 'success') {
      log('skip', r.email, '已成功，跳过（--resume 默认开启）');
      continue;
    }
    if (opts.warmup && prev?.status === 'warmup_ok') {
      log('skip', r.email, '已首登成功，跳过（要重新养号先改 ledger 或删该条）');
      continue;
    }
    // 同一账号两次真实登录至少隔 minRetryMs（默认 24 小时），防止失败/中断后反复起 Chrome 触发风控
    if (!opts.force && prev?.lastRun && prev.status !== 'warmup_ok' && minRetryMs > 0) {
      const elapsed = Date.now() - Date.parse(prev.lastRun);
      if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < minRetryMs) {
        const leftH = ((minRetryMs - elapsed) / 3600000).toFixed(1);
        log('skip', r.email, `距上次登录尝试不足 ${opts.minRetryHours} 小时（还剩 ${leftH} 小时），跳过；确认要重试加 --force`);
        continue;
      }
    }
    candidates.push(r);
  }
  if (candidates.length === 0) {
    write('没有需要处理的账号');
    return { counts: ledger.summary(emails) };
  }

  const controller = new AbortController();
  const signal = controller.signal;
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  const activeContexts = new Set();
  let stopRequested = false;
  const stop = () => {
    stopRequested = true;
    controller.abort();
    for (const c of activeContexts) c.close().catch(() => {});
  };

  const ctx = {
    opts,
    ledger,
    client,
    log,
    browserFlow,
    signal,
    activeContexts,
    globalProxy: opts.proxy,
    proxyByEmail,
    proxyHashByEmail,
    secrets: globalSecrets,
  };

  const queue = [...candidates];
  const results = [];
  const worker = async () => {
    while (true) {
      if (signal.aborted) return;
      const row = queue.shift();
      if (!row) return;
      try {
        results.push(await processAccount(row, ctx));
      } catch (err) {
        const reason = redact(err?.message || '未知错误', globalSecrets);
        ledger.set(row.email, { status: 'failed', reason });
        log('failed', row.email, reason);
        results.push({ email: row.email, status: 'failed' });
      }
      if (queue.length > 0 && !signal.aborted) {
        const d = randomDelayMs(opts.minDelay, opts.maxDelay);
        if (d > 0) {
          log('wait', row.email, `等待 ${(d / 1000).toFixed(1)} 秒后处理下一个账号`);
          await new Promise((resolve) => {
            const t = setTimeout(resolve, d);
            signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
          });
        }
      }
    }
  };

  const workers = [];
  for (let i = 0; i < Math.min(opts.concurrency, candidates.length); i++) workers.push(worker());
  await Promise.all(workers);

  if (stopRequested) write('已中断，ledger 已保存');
  const finalSum = ledger.summary(emails);
  write(`汇总: 成功 ${finalSum.success} / 需人工 ${finalSum.needs_human} / 失败 ${finalSum.failed} / 待处理 ${finalSum.pending + (finalSum.running || 0)}`);
  return { counts: finalSum, results, interrupted: stopRequested };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`参数错误: ${err.message}\n${HELP}`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }
  const controller = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    if (!interrupted) {
      interrupted = true;
      process.stderr.write('\n收到 Ctrl+C，正在关闭浏览器并保存进度…\n');
      controller.abort();
    } else {
      process.exit(130);
    }
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigint);
  try {
    const result = await runBatch(opts, { signal: controller.signal, write: (l) => process.stdout.write(l + '\n') });
    if (result.interrupted) process.exitCode = 130;
  } catch (err) {
    const secrets = [];
    process.stderr.write(`错误: ${redact(err?.message || String(err), secrets)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SENSITIVE_PARAMS = /^(code|state|token|access_token|id_token|refresh_token|authuser|session|sid|sig|signature|key|secret|password|assertion|client_secret)$/i;

/** 把 URL 里敏感查询参数打码，日志里只用这个。 */
export function sanitizeUrl(raw) {
  try {
    const u = new URL(String(raw));
    const parts = [];
    for (const [k, v] of u.searchParams.entries()) {
      parts.push(`${k}=${SENSITIVE_PARAMS.test(k) ? '***' : v.length > 80 ? v.slice(0, 80) + '…' : v}`);
    }
    return u.origin + u.pathname + (parts.length ? '?' + parts.join('&') : '');
  } catch {
    return String(raw).replace(/([?&](?:code|state|token|access_token|id_token|refresh_token|session|sig|key)=)[^&\s]+/gi, '$1***');
  }
}

/** 从要输出的文本中去掉已知秘密和常见令牌形态。 */
export function redact(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 3) out = out.split(s).join('***');
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***');
  out = out.replace(/ya29\.[A-Za-z0-9._~-]+/g, 'ya29.***');
  out = out.replace(/1\/\/[A-Za-z0-9._~-]+/g, '1//***');
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '***@***');
  out = out.replace(/([?&](?:code|state|access_token|id_token|refresh_token|session)=)[^&\s]+/gi, '$1***');
  return out;
}

export function sha16(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
}

export function parseProxy(proxyUrl, serverUrl) {
  if (!proxyUrl) return null;
  let u;
  try {
    u = new URL(proxyUrl);
  } catch {
    throw new Error('proxy_url 格式不对');
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error('proxy_url 只支持 http:// 或 https:// 代理');
  }
  const host = u.hostname;
  const server = `${u.protocol}//${host}${u.port ? ':' + u.port : ''}`;
  let bypass = 'localhost,127.0.0.1';
  try {
    const sh = new URL(serverUrl).hostname;
    if (sh && !bypass.split(',').includes(sh)) bypass += ',' + sh;
  } catch {
    // 忽略
  }
  return {
    server,
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    bypass,
  };
}

export function secretList({ password, adminPassword, proxyUrl, totpSecret }) {
  // totpSecret 是 2FA 密钥本身（不是 6 位码，码每秒在变），一并脱敏
  const list = [];
  if (password) list.push(password);
  if (adminPassword) list.push(adminPassword);
  if (totpSecret) list.push(totpSecret);
  if (proxyUrl) {
    try {
      const u = new URL(proxyUrl);
      if (u.password) list.push(decodeURIComponent(u.password));
      if (u.username) list.push(decodeURIComponent(u.username));
    } catch {
      // 忽略
    }
  }
  return list;
}

const CHALLENGE_TEXT_RE = [
  /try another way/i,
  /confirm you'?re trying to sign in/i,
  /2-step verification/i,
  /two-step verification/i,
  /verify it'?s you/i,
  /verification code/i,
  /confirm your recovery email/i,
  /check your (phone|email|recovery)/i,
  /tap yes on your phone/i,
  /google prompt/i,
  /enter the code/i,
  /两步验证/i,
  /两步验证码/i,
  /辅助邮箱/i,
  /确认您的恢复邮箱/i,
  /验证码/i,
  /手机确认/i,
  /确认您/,
  /试试其他方式/,
  /需要验证/i,
];

const CHALLENGE_URL_RE = /(challenge|speedbump|recaptcha|\/totp\b|\/verify\b)/i;
const SAFE_CHALLENGE_URL_RE = /\/(challenge)\/(pwd|identifier)(\/|\?|$)/i;

const PASSWORD_ERROR_RE = /wrong password|incorrect password|密码错误|密码不正确/i;
const DISABLED_RE = /account (has been )?disabled|your account was disabled|账号已停用|账号已被停用|帐号已停用/i;
const CONSENT_URL_RE = /(oauth2|signin\/oauth|\/consent)/i;
const CONSENT_TEXT_RE = /wants to access your google account|想要访问您的 ?google ?账号|要访问您的 ?google ?账号|wants to access your account/i;

// 首登养号：不走第三方 OAuth，直接做一次普通 Google 登录，落在我的账号页即算成功。
export const WARMUP_URL = 'https://accounts.google.com/ServiceLogin?hl=en&continue=https://myaccount.google.com/';
export const WARMUP_SUCCESS_RE = /^https:\/\/myaccount\.google\.com(\/|$)/i;

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

function isChallengePage({ url, text, hasPasswordInput, hasEmailInput, consent }) {
  if (hasPasswordInput || hasEmailInput || consent) return false;
  const cleanUrl = SAFE_CHALLENGE_URL_RE.test(url) ? '' : url;
  if (CHALLENGE_URL_RE.test(cleanUrl)) return true;
  return CHALLENGE_TEXT_RE.some((re) => re.test(text));
}

async function pageText(page) {
  try {
    return await page.evaluate(() => (document.body ? document.body.innerText || '' : ''));
  } catch {
    return '';
  }
}

async function firstVisible(page, selectors) {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: 300 })) return loc;
    } catch {
      // 继续
    }
  }
  return null;
}

async function clickAny(page, selectors) {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: 300 })) {
        await loc.click({ timeout: 2000 });
        return sel;
      }
    } catch {
      // 继续
    }
  }
  return null;
}

async function screenshotSafe(page, dir, email) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* 忽略 */ }
    await page.evaluate(() => {
      for (const el of document.querySelectorAll('input[type=password], input[name=Passwd], input[autocomplete="current-password"]')) {
        try {
          el.value = '';
          el.setAttribute('value', '');
        } catch { /* 忽略 */ }
      }
    }).catch(() => {});
    const file = path.join(dir, `${sha16(email)}-${Date.now()}.png`);
    await page.screenshot({ path: file, fullPage: false });
    return file;
  } catch {
    return null;
  }
}

/**
 * 默认浏览器策略：用 Playwright Chromium 驱动 Google 登录/授权页；遇到验证码/二次验证停下来等本人处理。
 * 返回 { status: 'callback' | 'failed' | 'needs_human' | 'interrupted', reason?, screenshot? }
 */
export async function defaultBrowserFlow(opts) {
  const {
    url, email, password, proxyUrl = '', serverUrl,
    profileDir, headless = false,
    humanTimeoutMs = 600000, accountTimeoutMs = 300000,
    screenshots = false, screenshotDir,
    log = () => {}, signal, registerContext,
    chromium: chromiumOverride,
    channel = 'auto',
    warmup = false,
    warmupUrl = WARMUP_URL,
    warmupSuccessRe = WARMUP_SUCCESS_RE,
  } = opts;

  const startUrl = warmup ? warmupUrl : url;
  const isWarmupDone = (currentUrl) => warmup && warmupSuccessRe.test(currentUrl);

  let chromium = chromiumOverride;
  if (!chromium) {
    const pw = await import('playwright');
    chromium = pw.chromium;
  }

  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const proxy = parseProxy(proxyUrl, serverUrl);
  const launchOpts = {
    headless,
    locale: 'en-US',
    viewport: { width: 1280, height: 900 },
    // 100xAPI 出口代理走 HTTP/2 访问 Google 会挂起，HTTP/1.1 正常；固定关掉 HTTP/2。
    args: ['--disable-http2'],
    ...(proxy ? { proxy } : {}),
  };
  // auto 优先用本机真实 Chrome：Playwright 自带的 Chrome for Testing 会被 Google 判
  // 「This browser or app may not be secure」直接拒绝登录；没装 Chrome 再回退自带内核。
  let context;
  if (channel === 'chrome') {
    context = await chromium.launchPersistentContext(profileDir, { ...launchOpts, channel: 'chrome' });
  } else if (channel === 'chromium') {
    context = await chromium.launchPersistentContext(profileDir, launchOpts);
  } else {
    try {
      context = await chromium.launchPersistentContext(profileDir, { ...launchOpts, channel: 'chrome' });
    } catch (err) {
      if (!/not found|doesn't exist|ENOENT/i.test(String(err?.message))) throw err;
      context = await chromium.launchPersistentContext(profileDir, launchOpts);
    }
  }
  if (registerContext) registerContext(context);
  const page = context.pages()[0] || await context.newPage();
  try {
    page.setDefaultTimeout(5000);
    let automationDeadline = Date.now() + accountTimeoutMs;
    try {
      await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(30000, accountTimeoutMs) });
    } catch (err) {
      if (!signal?.aborted) {
        return { status: 'failed', reason: `打开登录页失败: ${err?.name || 'error'}` };
      }
    }
    let lastClick = 0;
    let challengeNotified = false;
    let filledEmailFor = '';
    let filledPasswordFor = '';
    let emailSubmittedAt = 0;

    while (true) {
      if (signal?.aborted) return { status: 'interrupted', reason: '收到中断' };

      const currentUrl = page.url();
      if (currentUrl.includes('/oauth-callback')) {
        log('browser', email, '已到授权回调页');
        return { status: 'callback' };
      }
      if (isWarmupDone(currentUrl)) {
        log('success', email, '首登完成（普通登录 Google 正常）');
        return { status: 'warmup_ok' };
      }

      let text = '';
      try {
        text = await pageText(page);
      } catch {
        return { status: 'failed', reason: '浏览器页面已关闭' };
      }
      const lowerUrl = currentUrl.toLowerCase();

      if (PASSWORD_ERROR_RE.test(text)) {
        return { status: 'failed', reason: 'password_rejected' };
      }
      if (DISABLED_RE.test(text)) {
        return { status: 'failed', reason: 'account_disabled' };
      }

      const passwordInput = await firstVisible(page, [
        'input[type=password]',
        'input[name=Passwd]',
        'input[autocomplete="current-password"]',
      ]);
      const emailInput = passwordInput ? null : await firstVisible(page, [
        'input[type=email]',
        '#identifierId',
        'input[name=identifier]',
        'input[autocomplete="username"]',
      ]);
      const consent = CONSENT_TEXT_RE.test(text) || (CONSENT_URL_RE.test(lowerUrl) && /allow|continue|允许|继续|同意|授权/i.test(text));

      if (passwordInput) {
        const fillKey = currentUrl + '|' + email;
        if (filledPasswordFor !== fillKey) {
          await passwordInput.fill(password);
          filledPasswordFor = fillKey;
          log('browser', email, '已填写密码');
        }
        const clicked = await clickAny(page, [
          '#passwordNext',
          'button:has-text("Next")',
          'button:has-text("下一步")',
          'input[type=submit]',
        ]);
        if (clicked) await sleep(1200, signal);
        continue;
      }

      if (emailInput) {
        const fillKey = currentUrl + '|' + email;
        if (filledEmailFor !== fillKey) {
          await emailInput.fill(email);
          filledEmailFor = fillKey;
          emailSubmittedAt = Date.now();
          log('browser', email, '已填写邮箱');
        }
        const clicked = await clickAny(page, [
          '#identifierNext',
          'button:has-text("Next")',
          'button:has-text("下一步")',
          'input[type=submit]',
        ]);
        if (clicked) await sleep(1000, signal);
        continue;
      }

      if (consent) {
        const now = Date.now();
        if (now - lastClick > 1200) {
          const clicked = await clickAny(page, [
            '#submit_approve_access',
            'button:has-text("Allow")',
            'button:has-text("允许")',
            'button:has-text("Continue")',
            'button:has-text("继续")',
            'button:has-text("同意")',
            'button:has-text("授权")',
            '[role=button]:has-text("Allow")',
            '[role=button]:has-text("允许")',
            'input[type=submit]',
          ]);
          if (clicked) {
            lastClick = now;
            log('browser', email, '已点击授权同意');
            await sleep(1000, signal);
            continue;
          }
        }
      }

      if (isChallengePage({ url: currentUrl, text, hasPasswordInput: !!passwordInput, hasEmailInput: !!emailInput, consent })) {
        if (!challengeNotified) {
          challengeNotified = true;
          log('human', email, '需要本人在这台机器的浏览器窗口里完成验证，完成后工具会自动继续');
          log('browser', email, `当前页面: ${sanitizeUrl(currentUrl)}`);
        }
        let shot;
        if (screenshots) shot = await screenshotSafe(page, screenshotDir, email);
        const humanDeadline = Date.now() + humanTimeoutMs;
        let resolved = false;
        while (Date.now() < humanDeadline) {
          if (signal?.aborted) return { status: 'interrupted', reason: '收到中断' };
          await sleep(500, signal);
          let curUrl, curText;
          try {
            curUrl = page.url();
            curText = await pageText(page);
          } catch {
            return shot ? { status: 'needs_human', reason: '等待验证时页面被关闭', screenshot: shot } : { status: 'needs_human', reason: '等待验证时页面被关闭' };
          }
          if (curUrl.includes('/oauth-callback')) return { status: 'callback' };
          if (isWarmupDone(curUrl)) {
            log('success', email, '首登完成（普通登录 Google 正常）');
            return { status: 'warmup_ok' };
          }
          const pwd = await firstVisible(page, ['input[type=password]', 'input[name=Passwd]']);
          const emailIn = pwd ? null : await firstVisible(page, ['input[type=email]', '#identifierId']);
          const cons = CONSENT_TEXT_RE.test(curText) || (CONSENT_URL_RE.test(curUrl.toLowerCase()) && /allow|continue|允许|继续/i.test(curText));
          const stillChallenge = isChallengePage({ url: curUrl, text: curText, hasPasswordInput: !!pwd, hasEmailInput: !!emailIn, consent: cons });
          if (!stillChallenge && (curUrl !== currentUrl || pwd || emailIn || cons)) {
            log('human', email, '本人已完成验证，继续自动流程');
            challengeNotified = false;
            automationDeadline = Date.now() + accountTimeoutMs;
            resolved = true;
            break;
          }
        }
        if (!resolved) {
          if (screenshots && !shot) shot = await screenshotSafe(page, screenshotDir, email);
          return {
            status: 'needs_human',
            reason: '等待本人完成验证超时',
            ...(shot ? { screenshot: shot } : {}),
          };
        }
        continue;
      }

      // 账号选择页（多个已登录账号时出现）
      if (!emailInput && !passwordInput && !consent) {
        const chooser = await firstVisible(page, [
          `div[data-email="${email}"]`,
          `[data-identifier="${email}"]`,
        ]);
        if (chooser) {
          await chooser.click({ timeout: 2000 }).catch(() => {});
          await sleep(800, signal);
          continue;
        }
      }

      if (Date.now() > automationDeadline) {
        const shot = screenshots ? await screenshotSafe(page, screenshotDir, email) : null;
        return {
          status: 'failed',
          reason: 'account_timeout',
          ...(shot ? { screenshot: shot } : {}),
        };
      }
      await sleep(400, signal);
    }
  } finally {
    await context.close().catch(() => {});
  }
}

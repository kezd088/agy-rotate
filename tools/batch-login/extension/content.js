/* agy-pool 登录助手内容脚本。
   在 Google 登录页里做 DOM 填充和点击（等同密码管理器，不用 CDP 驱动登录），
   凭据从本机控制服务拿（经 background 中转，控制服务只认本扩展的 Origin）。
   账号配了 totp_secret 时，在两步验证页本机按密钥算 6 位码填入（等同手机验证器 App）；
   没配或遇到图片验证码、辅助邮箱、设备确认等页面时停下并上报，等本人手动处理。 */
(function () {
  'use strict';

  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) return;

  const IS_GOOGLE = /(^|\.)google\.com$/i.test(location.hostname);
  const IS_LOCAL_TEST = (location.hostname === '127.0.0.1' || location.hostname === 'localhost') && /^\/warmup\//.test(location.pathname);
  if (!IS_GOOGLE && !IS_LOCAL_TEST) return;

  function ask(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => resolve(resp || null));
      } catch {
        resolve(null);
      }
    });
  }

  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  }

  const rand = (a, b) => a + Math.floor(Math.random() * (b - a));
  let lastTotp = '';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 人工接管让位：本人在这台机器上真实操作过（事件 isTrusted）就暂停自动流程 3 分钟。
  const HUMAN_YIELD_MS = 3 * 60 * 1000;
  let humanAt = 0;
  ['mousedown', 'keydown', 'wheel', 'touchstart'].forEach((t) =>
    document.addEventListener(t, (e) => { if (e && e.isTrusted) humanAt = Date.now(); }, true));
  const humanHolding = () => humanAt && Date.now() - humanAt < HUMAN_YIELD_MS;

  let job = null;
  let started = false;
  let startedAt = 0;
  const sent = {};
  const sendEvent = (type, extra) => {
    const key = type + '|' + (extra && extra.reason ? extra.reason : '') + '|' + location.pathname;
    if (sent[key] && type !== 'failed') return;
    sent[key] = true;
    ask({ type: 'event', data: Object.assign({ type, url: location.href }, extra || {}) });
  };

  // React 受控 input：用原生 setter 逐字输入并派发事件，节奏模仿真人。
  async function setVal(el, val) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    el.focus();
    await sleep(rand(250, 550));
    setter.call(el, '');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    for (const ch of val) {
      if (humanHolding()) return false;
      el.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
      setter.call(el, el.value + ch);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true }));
      await sleep(rand(110, 240));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === val;
  }

  async function clickNext(sel) {
    await sleep(rand(700, 1400));
    if (humanHolding()) return false;
    let btn = sel ? document.querySelector(sel) : null;
    if (btn) {
      const real = btn.querySelector('button') || btn;
      real.click();
      return true;
    }
    const hit = Array.from(document.querySelectorAll('button')).find(
      (b) => /next|下一步|继续|verify|confirm|下一頁/i.test(b.textContent || '') && isVisible(b),
    );
    if (hit) {
      hit.click();
      return true;
    }
    return false;
  }

  // 步骤节流：同一步冷却 8 秒再允许重试，最多 6 次，防止无限点 Next 触发风控。
  const done = new Map();
  const tries = {};
  const RETRY_MS = 8000;
  const MAX_TRY = 6;
  const busy = (k) => done.has(k) && Date.now() - done.get(k) < RETRY_MS;
  const skip = (k) => busy(k) || (tries[k] || 0) >= MAX_TRY;
  const mark = (k) => {
    done.set(k, Date.now());
    tries[k] = (tries[k] || 0) + 1;
  };
  let acting = false;

  async function step(key, fill) {
    if (acting || skip(key)) return;
    acting = true;
    mark(key);
    try {
      await sleep(rand(500, 1100));
      await fill();
    } catch (e) {
      console.warn('[agy-pool] 步骤异常:', key, e && e.message);
    } finally {
      acting = false;
    }
  }

  function visiblePassword() {
    return Array.from(document.querySelectorAll('input[type="password"], input[name=Passwd]')).find(isVisible) || null;
  }

  function bodyText() {
    return document.body ? document.body.innerText || '' : '';
  }

  const CONSENT_TEXT_RE = /wants to access your google account|想要访问您的 ?google ?账号|要访问您的 ?google ?账号|wants to access your account/i;

  function findConsentButton() {
    const txt = bodyText();
    const onOauth = /(\/o\/oauth2\/|\/signin\/oauth|oauthchooseaccount|\/consent)/.test(location.pathname + location.href);
    if (!CONSENT_TEXT_RE.test(txt) && !(onOauth && /allow|continue|sign in|允许|继续|同意|授权|登录/i.test(txt))) return null;
    // Google 新授权页（/signin/oauth/v3/...）的同意按钮叫「Sign in」或「Continue」/「允许」
    return Array.from(document.querySelectorAll('button, [role="button"], input[type=submit]')).find(
      (b) => /^(allow|continue|sign in|允许|继续|同意|授权|登录)$/i.test((b.textContent || b.value || '').trim()) && isVisible(b) && !b.disabled,
    ) || null;
  }

  function findChooserTile(email) {
    let tile = document.querySelector('[data-identifier="' + email + '"]');
    if (tile && isVisible(tile)) return tile;
    tile = document.querySelector(`div[data-email="${email}"]`);
    if (tile && isVisible(tile)) return tile;
    return null;
  }

  function visibleTotpInput() {
    const el = document.querySelector('#totpPin, input[name="totpPin"], input[autocomplete="one-time-code"]');
    return el && el.type !== 'hidden' && isVisible(el) ? el : null;
  }

  // 两步验证方式选择页：优先点「验证器 App」，没有就点「试试其他方式」
  function findTotpChoice() {
    if (!job || !job.totp) return null;
    const cands = Array.from(document.querySelectorAll('a, button, [role="link"], [role="button"], li')).filter(isVisible);
    const pick = (re) => cands.find((b) => re.test((b.textContent || '').replace(/\s+/g, ' ').trim()));
    return (
      pick(/^(google )?authenticator( app)?$|get a verification code from the google authenticator app|使用验证器|身份验证器/i) ||
      pick(/^try another way$|^试试其他方式$/i) ||
      null
    );
  }

  // 可选提示页（如登录后的 passkey 注册 speedbump）：点「暂不/跳过」，不创建通行密钥也不绕过安全检查
  function findSpeedbumpSkip() {
    if (!/\/speedbump\//.test(location.pathname)) return null;
    const btns = Array.from(document.querySelectorAll('button, [role="button"], a, [role="link"]')).filter(isVisible);
    return btns.find((b) => /^(not now|skip|do this later|maybe later|no thanks|暂不|跳过|以后再说|现在不要|稍后)$/i.test((b.textContent || '').replace(/\s+/g, ' ').trim())) || null;
  }

  function viewSummary() {
    const txt = bodyText().replace(/\s+/g, ' ').trim();
    const choices = [];
    for (const el of document.querySelectorAll('button, [role="button"], a, [role="link"], li')) {
      if (!isVisible(el)) continue;
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48);
      if (t && !choices.includes(t)) choices.push(t);
      if (choices.length >= 14) break;
    }
    const inputs = Array.from(document.querySelectorAll('input')).filter(isVisible).map((i) => `${i.type || 'text'}#${i.id || ''}[${i.name || ''}]`).slice(0, 8);
    return { text: txt.slice(0, 400), choices, inputs };
  }

  async function freshTotp() {
    const r = await ask({ type: 'totp', last: lastTotp });
    if (r && r.code) {
      lastTotp = r.code;
      return r.code;
    }
    return '';
  }

  // 已知需要本人处理的页面（不自动处理）
  function detectChallenge() {
    const u = location.href.toLowerCase();
    const txt = bodyText();
    const capImg = document.querySelector('#captchaimg, img[src*="/Captcha"], img[src*="captcha"]');
    if ((capImg && isVisible(capImg)) || Array.from(document.querySelectorAll('input[name="ca"], input#ca')).find(isVisible) ||
        /type the text you hear or see|输入你(听到|看到)的(字符|文字)/i.test(txt)) return '图片验证码';
    if (/\/sorry\/|\/recaptcha/.test(u)) return '验证码';
    if (/rejected|disabled|deniedsigninrejected|\/challenge\/dp\b/.test(u)) return '账号被拒/停用/设备验证';
    if (/changepassword|updatepassword|speedbump\/changepw/.test(u)) return '要求更换密码';
    if (/\/challenge\/(ipp|iap|kpp)\b/.test(u)) return '手机/额外验证';
    if (/\/signin\/challenge\//.test(location.pathname) && !/\/challenge\/(pwd|identifier)$/.test(location.pathname)) return '两步验证/身份验证';
    if (document.querySelector('#totpPin') && isVisible(document.querySelector('#totpPin'))) return '两步验证';
    if (document.querySelector('input[name="knowledgePreregisteredEmailResponse"]')) return '辅助邮箱验证';
    if (/\/speedbump\//.test(u)) return '确认页';
    if (/try another way|2-step verification|two-step verification|verify it'?s you|confirm you'?re trying to sign in|confirm your recovery email|tap yes on your phone|试试其他方式|两步验证|需要验证/i.test(txt)) return '身份验证';
    return '';
  }

  const PASSWORD_ERROR_RE = /wrong password|incorrect password|密码错误|密码不正确/i;
  const DISABLED_RE = /account (has been )?disabled|your account was disabled|账号已停用|账号已被停用|帐号已停用/i;
  const REJECTED_TEXT_RE = /this browser or app may not be secure|couldn'?t sign you in|browser or app may not be secure/i;

  function warmupDone() {
    if (!job || !job.warmup || !job.warmupSuccessPattern) return false;
    try {
      return new RegExp(job.warmupSuccessPattern, 'i').test(location.href);
    } catch {
      return false;
    }
  }

  let lastHref = location.href;
  let pageReadyAt = Date.now() + rand(1200, 2200);
  let challengeFor = '';

  function tick() {
    if (!job) return;
    if (Date.now() - startedAt > 20 * 60 * 1000) return;

    if (location.href !== lastHref) {
      lastHref = location.href;
      done.clear();
      pageReadyAt = Date.now() + rand(1200, 2200);
    }

    if (warmupDone()) {
      sendEvent('warmup_ok');
      return;
    }

    if (humanHolding()) return;

    const txt = bodyText();
    if (PASSWORD_ERROR_RE.test(txt)) {
      sendEvent('failed', { reason: 'password_rejected' });
      return;
    }
    if (DISABLED_RE.test(txt)) {
      sendEvent('failed', { reason: 'account_disabled' });
      return;
    }
    if (/\/v3\/signin\/rejected/.test(location.pathname) || (REJECTED_TEXT_RE.test(txt) && !visiblePassword() && !document.querySelector('#identifierId'))) {
      sendEvent('failed', { reason: 'signin_rejected' });
      return;
    }

    if (acting || Date.now() < pageReadyAt) return;

    // 「Verify it's you」纯确认页：只有一个 Next，点过去
    if (/\/signin\/confirmidentifier/.test(location.pathname)) {
      if (challengeFor) {
        challengeFor = '';
        sendEvent('resumed');
      }
      const go = Array.from(document.querySelectorAll('button,[role="button"]')).find(
        (b) => /^(next|下一步|继续|continue)$/i.test((b.textContent || '').trim()) && isVisible(b) && !b.disabled,
      );
      if (go) return void step('confirmid', async () => { await sleep(rand(400, 900)); go.click(); });
      return;
    }

    const email = document.querySelector('#identifierId');
    const emailIn = email && isVisible(email) ? email : null;
    if (emailIn) {
      if (challengeFor) {
        challengeFor = '';
        sendEvent('resumed');
      }
      if (!emailIn.value) {
        return void step('email', async () => {
          if (await setVal(emailIn, job.email)) {
            sendEvent('filled_email');
            await clickNext('#identifierNext');
          }
        });
      }
      // Google 有时按 login_hint 把邮箱预填在框里：只点下一步，不改内容也不覆盖成别的号
      if (emailIn.value.trim().toLowerCase() === String(job.email || '').trim().toLowerCase()) {
        return void step('emailnext', async () => {
          if (await clickNext('#identifierNext')) sendEvent('email_prefilled');
        });
      }
      return;
    }

    const pw = visiblePassword();
    if (pw) {
      if (challengeFor) {
        challengeFor = '';
        sendEvent('resumed');
      }
      if (!pw.value) {
        return void step('pw', async () => {
          if (await setVal(pw, job.password)) {
            sendEvent('filled_password');
            await clickNext('#passwordNext');
          }
        });
      }
      return;
    }

    const consentBtn = findConsentButton();
    if (consentBtn) {
      if (challengeFor) {
        challengeFor = '';
        sendEvent('resumed');
      }
      return void step('consent', async () => {
        await sleep(rand(400, 900));
        consentBtn.click();
        sendEvent('consent_clicked');
      });
    }

    // 可选提示页（passkey 注册等）：点「暂不/跳过」继续，不点账号块
    const skipBtn = findSpeedbumpSkip();
    if (skipBtn) {
      if (challengeFor) {
        challengeFor = '';
        sendEvent('resumed');
      }
      const label = (skipBtn.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      return void step('speedbumpskip', async () => {
        await sleep(rand(400, 900));
        skipBtn.click();
        sendEvent('speedbump_skipped', { reason: label });
      });
    }

    // 账号选择页才点账号块；其他页面（如 speedbump 顶部）的账号/邮箱元素不能当选项点
    const onChooserPage = /accountchooser|oauthchooseaccount|\/chooser/i.test(location.pathname + location.search);
    const tile = onChooserPage ? findChooserTile(job.email) : null;
    if (tile) {
      if (challengeFor) {
        challengeFor = '';
        sendEvent('resumed');
      }
      return void step('chooser', async () => {
        await sleep(rand(400, 900));
        tile.click();
        sendEvent('chooser_clicked');
      });
    }

    // 两步验证码输入框：有密钥就现算一个填入并提交
    const totpIn = visibleTotpInput();
    if (totpIn && job.totp) {
      if (challengeFor) {
        challengeFor = '';
        sendEvent('resumed');
      }
      if (!totpIn.value) {
        return void step('totp', async () => {
          const code = await freshTotp();
          if (!code) return;
          if (await setVal(totpIn, code)) {
            sendEvent('filled_totp');
            await clickNext('#totpNext');
          }
        });
      }
      return;
    }

    // 两步验证方式选择页（有密钥才点进去）
    const pick = findTotpChoice();
    if (pick) {
      if (challengeFor) {
        challengeFor = '';
        sendEvent('resumed');
      }
      const label = (pick.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      // 行本身可能不吃点击，优先点行内的可点元素
      const target = pick.matches('a, button, [role="link"], [role="button"]')
        ? pick
        : pick.querySelector('a, button, [role="link"], [role="button"]') || pick;
      return void step('totpchoice', async () => {
        await sleep(rand(400, 900));
        try { target.scrollIntoView({ block: 'center' }); } catch { /* 忽略 */ }
        const r = target.getBoundingClientRect();
        const opts = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window };
        for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
          try { target.dispatchEvent(new MouseEvent(t, opts)); } catch { /* 忽略 */ }
        }
        target.click();
        sendEvent('totp_choice_clicked', { reason: label });
      });
    }

    // 没有可填的输入框：判断是不是需要本人处理的页面
    const stuck = detectChallenge();
    if (stuck) {
      if (challengeFor !== location.href) {
        challengeFor = location.href;
        sendEvent('challenge', { reason: stuck, view: viewSummary() });
      }
      return;
    }
    if (challengeFor) {
      challengeFor = '';
      sendEvent('resumed');
    }
  }

  let deb = null;
  const schedule = () => {
    if (deb) return;
    deb = setTimeout(() => {
      deb = null;
      try { tick(); } catch (e) { /* 忽略 */ }
    }, 700);
  };

  async function pollJob() {
    if (started) return;
    const r = await ask({ type: 'getJob' });
    if (!r || !r.active || !r.email || !r.password) return;
    job = r;
    started = true;
    startedAt = Date.now();
    const obs = new MutationObserver(schedule);
    if (document.body) obs.observe(document.body, { childList: true, subtree: true });
    setInterval(() => {
      try { tick(); } catch (e) { /* 忽略 */ }
    }, 1000);
    schedule();
  }

  pollJob();
  setInterval(pollJob, 1000);
})();

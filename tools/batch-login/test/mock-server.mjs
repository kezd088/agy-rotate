// 本地 mock agy-rotate + Google 登录页 fixture，用来端到端测试批量登录工具（不访问真实 Google）。
import http from 'node:http';
import crypto from 'node:crypto';

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => resolve(data));
  });
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export async function startMockServer(options = {}) {
  const state = {
    mode: options.mode || 'open', // open | admin
    adminPassword: options.adminPassword || 'admin-secret-pw',
    csrf: 'csrf-test-token',
    accounts: options.accounts || {}, // email -> { password, challenge, disabled, needsValidation }
    sessions: new Map(), // state -> { email, done, error, account, note, proxyUrl }
    proxyOwners: new Map(), // 出口 host:port -> email
    logins: [], // /api/login 请求记录
    passwordAttempts: {}, // email -> count
    callbackCount: 0,
    solved: new Set(), // 已由“本人”完成验证的 email
    authMeCalls: 0,
    adminLoginCalls: 0,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const cookie = req.headers.cookie || '';
    const adminAuthed = cookie.split(/;\s*/).some((c) => c === 'agy_session=ok');
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    const html = (body, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    };

    if (path === '/api/auth/me') {
      state.authMeCalls++;
      if (state.mode !== 'admin') return send(404, { error: { message: 'not found' } });
      if (!adminAuthed) return send(401, { error: { message: '未登录' } });
      return send(200, { ok: true, csrf: state.csrf });
    }

    if (path === '/api/auth/login' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      state.adminLoginCalls++;
      if (state.mode !== 'admin' || body.password !== state.adminPassword) {
        return send(401, { error: { message: '密码错误' } });
      }
      return send(200, { ok: true, csrf: state.csrf }, { 'Set-Cookie': 'agy_session=ok; HttpOnly; Path=/' });
    }

    if (path === '/api/login' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const valid = state.mode === 'admin'
        ? (adminAuthed && req.headers['x-agy-csrf'] === state.csrf)
        : req.headers['x-agy-rotate'] === '1';
      state.logins.push({
        valid,
        mode: state.mode,
        xRotate: req.headers['x-agy-rotate'] || '',
        csrf: req.headers['x-agy-csrf'] || '',
        cookie,
        email: body.hint || '',
        proxyUrl: body.proxyUrl || '',
      });
      if (!valid) return send(403, { error: { message: '缺少或无效的 CSRF' } });
      const email = body.hint;
      const proxyUrl = String(body.proxyUrl || '').trim();
      if (proxyUrl) {
        let u;
        try { u = new URL(proxyUrl); } catch { return send(400, { error: { message: '代理地址格式不对' } }); }
        if (!['http:', 'https:'].includes(u.protocol)) return send(400, { error: { message: '代理只支持 http/https' } });
        const exitKey = `${u.hostname.toLowerCase()}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
        const owner = state.proxyOwners.get(exitKey);
        if (owner && owner !== email) return send(400, { error: { message: `代理 ${u.protocol}//${exitKey} 已绑定账号 ${owner}` } });
        state.proxyOwners.set(exitKey, email);
      }
      const sid = crypto.randomBytes(8).toString('hex');
      state.sessions.set(sid, { email, note: body.note || '', proxyUrl, done: false });
      return send(200, {
        url: `http://127.0.0.1:${server.address().port}/google/identifier?state=${sid}&email=${encodeURIComponent(email)}`,
        state: sid,
      });
    }

    if (path.startsWith('/api/login/') && req.method === 'GET') {
      if (state.mode === 'admin' && !adminAuthed) return send(401, { error: { message: '请先登录管理后台' } });
      const sid = decodeURIComponent(path.slice('/api/login/'.length));
      const sess = state.sessions.get(sid);
      if (!sess) return send(404, { error: { message: '授权会话不存在或已过期' } });
      if (!sess.done) return send(200, { done: false });
      return send(200, { done: true, ...(sess.error ? { error: sess.error } : {}), ...(sess.account ? { account: sess.account } : {}) });
    }

    // ---- fixture Google 页面 ----
    if (path === '/google/identifier') {
      const sid = esc(url.searchParams.get('state') || '');
      return html(`<!doctype html><html><head><title>Sign in - Google Accounts</title></head><body>
        <h1>Sign in</h1><p>Use your Google Account</p>
        <input id="identifierId" type="email" name="identifier" autocomplete="username">
        <button id="identifierNext" type="button">Next</button>
        <script>
          document.getElementById('identifierNext').onclick = () => {
            const email = document.getElementById('identifierId').value;
            location.href = '/google/password?state=${encodeURIComponent(sid)}&email=' + encodeURIComponent(email);
          };
        </script></body></html>`);
    }

    if (path === '/google/password') {
      const sid = esc(url.searchParams.get('state') || '');
      const email = esc(url.searchParams.get('email') || '');
      return html(`<!doctype html><html><head><title>Sign in - Google Accounts</title></head><body>
        <h1>Welcome</h1><div id="msg"></div>
        <input type="password" name="Passwd" id="password" autocomplete="current-password">
        <button id="passwordNext" type="button">Next</button>
        <script>
          const sid = ${JSON.stringify(sid)}, email = ${JSON.stringify(email)};
          document.getElementById('passwordNext').onclick = async () => {
            const password = document.getElementById('password').value;
            const r = await fetch('/fixture/login', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({state:sid, email, password})});
            const j = await r.json();
            if (j.error === 'wrong_password') { document.getElementById('msg').textContent = 'Wrong password. Try again.'; return; }
            location.href = j.next;
          };
        </script></body></html>`);
    }

    if (path === '/google/challenge') {
      const sid = esc(url.searchParams.get('state') || '');
      const email = esc(url.searchParams.get('email') || '');
      return html(`<!doctype html><html><head><title>Verify it's you</title></head><body>
        <h1>Verify it's you</h1><p>2-Step Verification. Try another way. Enter the code.</p>
        <script>
          const sid = ${JSON.stringify(sid)}, email = ${JSON.stringify(email)};
          setInterval(async () => {
            const r = await fetch('/fixture/challenge-status?email=' + encodeURIComponent(email));
            const j = await r.json();
            if (j.solved) location.href = '/google/consent?state=' + encodeURIComponent(sid) + '&email=' + encodeURIComponent(email);
          }, 150);
        </script></body></html>`);
    }

    if (path === '/google/consent') {
      const sid = esc(url.searchParams.get('state') || '');
      return html(`<!doctype html><html><head><title>Sign in - Google Accounts</title></head><body>
        <h1>Antigravity wants to access your Google Account</h1>
        <p>This will allow Antigravity to sign in with your Google Account.</p>
        <button id="submit_approve_access" type="button">Allow</button>
        <script>
          document.getElementById('submit_approve_access').onclick = () => {
            location.href = '/oauth-callback?state=${encodeURIComponent(sid)}&code=fixture-code-${encodeURIComponent(sid)}';
          };
        </script></body></html>`);
    }

    if (path === '/google/disabled') {
      return html(`<!doctype html><html><body><h1>Your account has been disabled</h1></body></html>`);
    }

    if (path === '/oauth-callback') {
      const sid = url.searchParams.get('state') || '';
      const sess = state.sessions.get(sid);
      if (!sess) return html('<h1>授权链接无效</h1>', 400);
      const cfg = state.accounts[sess.email] || {};
      sess.done = true;
      sess.account = {
        email: sess.email,
        status: cfg.needsValidation ? 'validation_required' : 'active',
        ...(cfg.needsValidation ? { validationUrl: 'https://example.invalid/validate?token=SECRET-TOKEN-SHOULD-NOT-LEAK' } : {}),
      };
      state.callbackCount++;
      return html(`<!doctype html><html><body><h1>已添加账号 ${esc(sess.email)}</h1></body></html>`);
    }

    if (path === '/fixture/login' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const sess = state.sessions.get(body.state);
      const cfg = state.accounts[body.email] || {};
      state.passwordAttempts[body.email] = (state.passwordAttempts[body.email] || 0) + 1;
      if (!sess) return send(400, { error: 'bad_state' });
      if (cfg.disabled) return send(200, { next: `/google/disabled?state=${body.state}` });
      if (body.password !== cfg.password) return send(200, { error: 'wrong_password' });
      if (cfg.challenge && !state.solved.has(body.email)) {
        return send(200, { next: `/google/challenge?state=${encodeURIComponent(body.state)}&email=${encodeURIComponent(body.email)}` });
      }
      return send(200, { next: `/google/consent?state=${encodeURIComponent(body.state)}&email=${encodeURIComponent(body.email)}` });
    }

    if (path === '/fixture/challenge-status') {
      const email = url.searchParams.get('email') || '';
      return send(200, { solved: state.solved.has(email) });
    }

    if (path === '/fixture/solve' && (req.method === 'POST' || req.method === 'GET')) {
      const body = req.method === 'POST' ? JSON.parse((await readBody(req)) || '{}') : {};
      const email = body.email || url.searchParams.get('email');
      state.solved.add(email);
      return send(200, { ok: true, email });
    }

    if (path === '/fixture/stats') {
      return send(200, {
        logins: state.logins,
        passwordAttempts: state.passwordAttempts,
        callbackCount: state.callbackCount,
        adminLoginCalls: state.adminLoginCalls,
        authMeCalls: state.authMeCalls,
      });
    }

    send(404, { error: { message: 'not found' } });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    solve(email) { state.solved.add(email); },
    stats() {
      return {
        logins: state.logins,
        passwordAttempts: { ...state.passwordAttempts },
        callbackCount: state.callbackCount,
        adminLoginCalls: state.adminLoginCalls,
        authMeCalls: state.authMeCalls,
      };
    },
    close() { return new Promise((resolve) => server.close(resolve)); },
  };
}

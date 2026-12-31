// 与 agy-rotate 看板接口通信的最小客户端：自动适配本机免登录模式和管理员 cookie+CSRF 模式。

export class AgyClient {
  constructor({ serverUrl, adminPassword = '', fetchImpl = fetch, log = () => {} }) {
    this.serverUrl = serverUrl.replace(/\/+$/, '');
    this.adminPassword = adminPassword || '';
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.cookies = new Map();
    this.csrf = '';
    this.mode = ''; // 'open' | 'admin'
  }

  #cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  #absorbCookies(res) {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const raw of list) {
      const first = String(raw).split(';')[0];
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (!name) continue;
      if (value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async raw(method, apiPath, { body, headers = {}, auth = false } = {}) {
    const h = { Accept: 'application/json', ...headers };
    const cookie = this.#cookieHeader();
    if (cookie) h.Cookie = cookie;
    if (auth) {
      if (this.mode === 'admin') {
        if (this.csrf) h['X-Agy-CSRF'] = this.csrf;
      } else if (this.mode === 'open') {
        h['X-Agy-Rotate'] = '1';
      }
    }
    let payload;
    if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await this.fetchImpl(this.serverUrl + apiPath, { method, headers: h, body: payload });
    this.#absorbCookies(res);
    return res;
  }

  async #errorFrom(res, what) {
    let msg = '';
    try {
      const txt = await res.text();
      try {
        const j = JSON.parse(txt);
        msg = j?.error?.message || j?.error || j?.message || '';
      } catch {
        msg = txt.slice(0, 200);
      }
    } catch {
      // 忽略
    }
    return new Error(`${what}失败（HTTP ${res.status}）${msg ? ': ' + msg : ''}`);
  }

  /** 探测认证模式并准备好 cookie/csrf。 */
  async connect() {
    const res = await this.raw('GET', '/api/auth/me');
    if (res.status === 200) {
      const data = await res.json().catch(() => ({}));
      if (!data.csrf) throw new Error('看板返回 200 但没有 csrf');
      this.csrf = data.csrf;
      this.mode = 'admin';
      return this.mode;
    }
    await res.text().catch(() => {});
    if (res.status === 404) {
      this.mode = 'open';
      return this.mode;
    }
    if (res.status === 401) {
      if (!this.adminPassword) {
        throw new Error('看板开启了管理员登录，请用 --admin-password-file 或环境变量 AGY_ROTATE_ADMIN_PASSWORD 提供密码');
      }
      const login = await this.raw('POST', '/api/auth/login', { body: { password: this.adminPassword } });
      if (login.status !== 200) throw await this.#errorFrom(login, '管理员登录');
      const data = await login.json().catch(() => ({}));
      if (!data.csrf) throw new Error('管理员登录成功但没有返回 csrf');
      this.csrf = data.csrf;
      this.mode = 'admin';
      return this.mode;
    }
    throw await this.#errorFrom(res, '探测看板认证模式');
  }

  async startLogin(email, note = '', proxyUrl = '') {
    const body = { hint: email, note, ...(proxyUrl ? { proxyUrl } : {}) };
    const res = await this.raw('POST', '/api/login', { body, auth: true });
    if (res.status !== 200) throw await this.#errorFrom(res, '创建登录会话');
    const data = await res.json();
    if (!data.url || !data.state) throw new Error('创建登录会话返回缺少 url/state');
    return data;
  }

  async loginStatus(state) {
    const res = await this.raw('GET', `/api/login/${encodeURIComponent(state)}`, {
      // 管理员模式下该接口不在 publicPath 里，必须带 cookie；cookie 由 raw 自动附带。
    });
    if (res.status === 404) {
      return { done: true, error: '授权会话不存在或已过期' };
    }
    if (res.status !== 200) throw await this.#errorFrom(res, '查询登录结果');
    return res.json();
  }
}

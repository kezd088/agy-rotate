import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseCSV, parseAccounts, loadAccountsFile, parseProxyList } from '../src/csv.mjs';
import { parseArgs } from '../login.mjs';
import { sanitizeUrl, redact, parseProxy, secretList, sha16 } from '../src/browser.mjs';
import { tempDir } from './helpers.mjs';

test('CSV：表头顺序变化、引号内逗号、转义引号、注释行、空行、BOM', () => {
  const text = '\uFEFF# 账号表\n\nnote,password,email,recovery_email\nalice,\"p,w\"\"1\",alice@test.local,rec@test.local\n\n# 中间注释\n\"有,逗号\",pw2,bob@test.local,\n';
  const { rows } = parseAccounts(text);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].email, 'alice@test.local');
  assert.equal(rows[0].password, 'p,w"1');
  assert.equal(rows[0].note, 'alice');
  assert.equal(rows[0].recoveryEmail, 'rec@test.local');
  assert.equal(rows[1].email, 'bob@test.local');
  assert.equal(rows[1].password, 'pw2');
  assert.equal(rows[1].note, '有,逗号');
  assert.equal(rows[1].recoveryEmail, '');
});

test('CSV：缺少 email/password 表头或数据行时报错', () => {
  assert.throws(() => parseAccounts('email,note\na@b.com,x\n'), /password/);
  assert.throws(() => parseAccounts('email,password\nnot-an-email,x\n'), /email 格式/);
  assert.throws(() => parseAccounts('email,password\na@b.com,\n'), /缺少 password/);
  assert.throws(() => parseAccounts('email,password\na@b.com,x\na@b.com,y\n'), /重复/);
  assert.deepEqual(parseCSV('a,b\n"x,y",z'), [['a', 'b'], ['x,y', 'z']]);
});

test('CSV：权限过宽给警告但不阻止', () => {
  const dir = tempDir();
  try {
    const f = path.join(dir, 'accounts.csv');
    fs.writeFileSync(f, 'email,password\na@test.local,pw\n', { mode: 0o644 });
    fs.chmodSync(f, 0o644);
    const { rows, warnings } = loadAccountsFile(f);
    assert.equal(rows.length, 1);
    assert.ok(warnings.some((w) => w.includes('权限过宽')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('参数解析：默认值与校验', () => {
  const o = parseArgs(['--accounts', 'a.csv']);
  assert.equal(o.concurrency, 1);
  assert.equal(o.minDelay, 5);
  assert.equal(o.maxDelay, 15);
  assert.equal(o.humanTimeout, 600);
  assert.equal(o.accountTimeout, 300);
  assert.equal(o.headless, false);
  assert.equal(o.warmup, false);
  assert.equal(o.engine, 'extension');
  assert.equal(o.channel, 'auto');
  assert.equal(parseArgs(['--accounts', 'a.csv', '--warmup']).warmup, true);
  assert.equal(parseArgs(['--accounts', 'a.csv']).minRetryHours, 24);
  assert.equal(parseArgs(['--accounts', 'a.csv']).force, false);
  assert.equal(parseArgs(['--accounts', 'a.csv', '--force', '--min-retry-hours', '6']).force, true);
  assert.equal(parseArgs(['--accounts', 'a.csv', '--min-retry-hours', '6']).minRetryHours, 6);
  assert.throws(() => parseArgs(['--accounts', 'a.csv', '--min-retry-hours', '-1']), /不能为负/);
  assert.throws(() => parseArgs(['--accounts', 'a.csv', '--concurrency', '2']), /一次只能跑一个账号/);
  assert.equal(parseArgs(['--accounts', 'a.csv', '--engine', 'playwright', '--concurrency', '3']).concurrency, 3);
  assert.equal(parseArgs(['--accounts', 'a.csv', '--engine', 'playwright']).engine, 'playwright');
  assert.throws(() => parseArgs(['--accounts', 'a.csv', '--engine', 'firefox']), /extension 或 playwright/);
  assert.equal(parseArgs(['--accounts', 'a.csv', '--channel', 'chrome']).channel, 'chrome');
  assert.throws(() => parseArgs(['--accounts', 'a.csv', '--channel', 'firefox']), /auto、chrome 或 chromium/);
  assert.deepEqual(parseArgs(['--accounts=a.csv', '--only', 'a@x.com,b@x.com', '--engine', 'playwright', '--concurrency=3']).only, ['a@x.com', 'b@x.com']);
  assert.throws(() => parseArgs(['--accounts', 'a.csv', '--concurrency', '4']), /1 到 3/);
  assert.throws(() => parseArgs(['--accounts', 'a.csv', '--min-delay', '10', '--max-delay', '5']), /不能小于/);
  assert.throws(() => parseArgs(['--bogus']), /未知参数/);
});

test('代理表：每行一个 http(s) 代理，忽略注释，拒绝其它协议', () => {
  const list = parseProxyList('# 注释\n\nhttp://u:p@1.2.3.4:8080\nhttps://u2:p2@proxy.example:443\n');
  assert.deepEqual(list, ['http://u:p@1.2.3.4:8080', 'https://u2:p2@proxy.example:443']);
  assert.throws(() => parseProxyList('socks5://u:p@1.2.3.4:1080\n'), /http:\/\/ 或 https:\/\//);
  assert.throws(() => parseProxyList('not a url\n'), /格式不对/);
  assert.throws(() => parseProxyList('# 只有注释\n'), /没有内容/);
});

test('日志脱敏：URL 敏感参数和令牌形态', () => {
  assert.equal(
    sanitizeUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=y&state=abc123&code=zzz'),
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=y&state=***&code=***',
  );
  assert.equal(redact('x Bearer abc.def ya29.QQQ 1//0gTOKEN', ['abc.def']), 'x Bearer *** ya29.*** 1//***');
  assert.ok(!redact('mail a@b.com').includes('a@b.com'));
  assert.equal(sha16('a@b.com').length, 16);
  assert.equal(parseProxy('', 'http://127.0.0.1:1'), null);
  const p = parseProxy('http://user:p%40ss@1.2.3.4:8080', 'http://127.0.0.1:18120');
  assert.equal(p.server, 'http://1.2.3.4:8080');
  assert.equal(p.username, 'user');
  assert.equal(p.password, 'p@ss');
  assert.ok(p.bypass.includes('127.0.0.1'));
  assert.deepEqual(secretList({ password: 'pw', proxyUrl: 'http://u:p@h:1' }), ['pw', 'p', 'u']);
});

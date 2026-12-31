import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startMockServer } from './mock-server.mjs';
import { runCli, tempDir, writeAccountsCsv, sleep } from './helpers.mjs';
import { sha16 } from '../src/browser.mjs';

function readLedger(stateDir) {
  return JSON.parse(fs.readFileSync(path.join(stateDir, 'ledger.json'), 'utf8'));
}

async function waitFor(fn, timeoutMs = 15000, interval = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(interval);
  }
  return false;
}

const BASE_HEADER = ['email', 'password', 'recovery_email', 'note'];

test('无管理员模式：正常账号 邮箱→密码→同意→回调→success，使用 X-Agy-Rotate: 1', async () => {
  const mock = await startMockServer({
    mode: 'open',
    accounts: { 'alice@test.local': { password: 'pw-alice-123' } },
  });
  const dir = tempDir();
  try {
    const accounts = writeAccountsCsv(dir, ['note', 'password', 'email', 'recovery_email'], [
      { email: 'alice@test.local', password: 'pw-alice-123', recovery_email: 'rec@test.local', note: 'note-a' },
    ]);
    const stateDir = path.join(dir, 'state');
    const res = await runCli([
      '--accounts', accounts, '--server', mock.url, '--state-dir', stateDir,
      '--headless', '--human-timeout', '10', '--account-timeout', '40', '--min-delay', '0', '--max-delay', '0',
    ]);
    assert.equal(res.code, 0, res.output);
    const ledger = readLedger(stateDir);
    assert.equal(ledger['alice@test.local'].status, 'success', JSON.stringify(ledger));
    assert.equal(ledger['alice@test.local'].attempts, 1);
    assert.equal(ledger['alice@test.local'].account.email, 'alice@test.local');
    assert.equal(ledger['alice@test.local'].account.status, 'active');
    assert.equal(ledger['alice@test.local'].account.hasValidationUrl, false);
    const st = mock.stats();
    assert.equal(st.logins.length, 1);
    assert.equal(st.logins[0].valid, true);
    assert.equal(st.logins[0].xRotate, '1');
    assert.equal(st.logins[0].csrf, '');
    assert.equal(st.passwordAttempts['alice@test.local'], 1);
    assert.equal(st.callbackCount, 1);
    assert.ok(fs.existsSync(path.join(stateDir, 'profiles', sha16('alice@test.local'))));
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(stateDir, 'ledger.json')).mode & 0o777, 0o600);
    assert.ok(res.output.includes('[success] alice@test.local'), res.output);
    assert.ok(!res.output.includes('pw-alice-123'));
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('管理员模式：先 /api/auth/me，再登录拿 cookie + csrf；调用带 X-Agy-CSRF 和 cookie', async () => {
  const mock = await startMockServer({
    mode: 'admin',
    adminPassword: 'admin-secret-123',
    accounts: { 'root@test.local': { password: 'pw-root-456' } },
  });
  const dir = tempDir();
  try {
    const accounts = writeAccountsCsv(dir, BASE_HEADER, [
      { email: 'root@test.local', password: 'pw-root-456' },
    ]);
    const pwFile = path.join(dir, 'admin.pw');
    fs.writeFileSync(pwFile, 'admin-secret-123\n', { mode: 0o600 });
    const stateDir = path.join(dir, 'state');
    const res = await runCli([
      '--accounts', accounts, '--server', mock.url, '--state-dir', stateDir,
      '--admin-password-file', pwFile, '--headless',
      '--human-timeout', '10', '--account-timeout', '40', '--min-delay', '0', '--max-delay', '0',
    ], { env: { AGY_ROTATE_ADMIN_PASSWORD: '' } });
    assert.equal(res.code, 0, res.output);
    const ledger = readLedger(stateDir);
    assert.equal(ledger['root@test.local'].status, 'success', JSON.stringify(ledger));
    const st = mock.stats();
    assert.ok(st.authMeCalls >= 1);
    assert.equal(st.adminLoginCalls, 1);
    assert.equal(st.logins.length, 1);
    assert.equal(st.logins[0].valid, true);
    assert.equal(st.logins[0].csrf, 'csrf-test-token');
    assert.match(st.logins[0].cookie, /agy_session=ok/);
    assert.equal(st.logins[0].xRotate, '');
    assert.ok(!res.output.includes('admin-secret-123'));
    assert.ok(!res.output.includes('pw-root-456'));

    // 管理员密码错误：报错退出，不泄漏密码
    const badFile = path.join(dir, 'bad.pw');
    fs.writeFileSync(badFile, 'wrong-admin-password\n', { mode: 0o600 });
    const badState = path.join(dir, 'state-bad');
    const badRes = await runCli([
      '--accounts', accounts, '--server', mock.url, '--state-dir', badState,
      '--admin-password-file', badFile, '--headless',
    ], { env: { AGY_ROTATE_ADMIN_PASSWORD: '' } });
    assert.equal(badRes.code, 1);
    assert.ok(badRes.output.includes('管理员登录失败'));
    assert.ok(!badRes.output.includes('wrong-admin-password'));
    assert.ok(!fs.existsSync(path.join(badState, 'ledger.json')) || !readLedger(badState)['root@test.local']);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('需要人工：停在 challenge 不自动过，本人完成后自动继续成功', async () => {
  const mock = await startMockServer({
    mode: 'open',
    accounts: { 'bob@test.local': { password: 'pw-bob-789', challenge: true } },
  });
  const dir = tempDir();
  try {
    const accounts = writeAccountsCsv(dir, BASE_HEADER, [
      { email: 'bob@test.local', password: 'pw-bob-789' },
    ]);
    const stateDir = path.join(dir, 'state');
    let output = '';
    const resultPromise = runCli([
      '--accounts', accounts, '--server', mock.url, '--state-dir', stateDir,
      '--headless', '--human-timeout', '20', '--account-timeout', '40', '--min-delay', '0', '--max-delay', '0',
    ], { onOutput: (out) => { output = out; }, timeoutMs: 60000 });

    const seen = await waitFor(() => output.includes('需要本人在这台机器的浏览器窗口里完成验证'));
    assert.ok(seen, `没有打印需人工提示: ${output}`);
    assert.ok(output.includes('[human] bob@test.local'));
    await sleep(800);
    // 工具没有自动越过 challenge
    assert.equal(mock.stats().callbackCount, 0);
    assert.equal(readLedger(stateDir)['bob@test.local'].status, 'running');
    assert.ok(!output.includes('pw-bob-789'));
    const stateHex = [...mock.state.sessions.keys()][0];
    assert.ok(stateHex && !output.includes(stateHex), '日志不应包含原始 state');

    // 模拟本人在浏览器窗口完成验证
    mock.solve('bob@test.local');
    const res = await resultPromise;
    assert.equal(res.code, 0, res.output);
    assert.ok(res.output.includes('本人已完成验证'));
    assert.ok(res.output.includes('[success] bob@test.local'), res.output);
    assert.equal(readLedger(stateDir)['bob@test.local'].status, 'success');
    assert.equal(mock.stats().passwordAttempts['bob@test.local'], 1);
    assert.equal(mock.stats().callbackCount, 1);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('需要人工超时：记 needs_human，保存安全截图', async () => {
  const mock = await startMockServer({
    mode: 'open',
    accounts: { 'carol@test.local': { password: 'pw-carol-321', challenge: true } },
  });
  const dir = tempDir();
  try {
    const accounts = writeAccountsCsv(dir, BASE_HEADER, [
      { email: 'carol@test.local', password: 'pw-carol-321' },
    ]);
    const stateDir = path.join(dir, 'state');
    const res = await runCli([
      '--accounts', accounts, '--server', mock.url, '--state-dir', stateDir,
      '--headless', '--human-timeout', '1', '--account-timeout', '30',
      '--min-delay', '0', '--max-delay', '0', '--screenshots',
    ]);
    assert.equal(res.code, 0, res.output);
    const ledger = readLedger(stateDir);
    assert.equal(ledger['carol@test.local'].status, 'needs_human', JSON.stringify(ledger));
    assert.match(ledger['carol@test.local'].reason, /超时/);
    assert.ok(res.output.includes('[needs_human] carol@test.local'));
    assert.ok(!res.output.includes('pw-carol-321'));
    assert.equal(mock.stats().callbackCount, 0);
    const shotDir = path.join(stateDir, 'screenshots');
    const shots = fs.readdirSync(shotDir).filter((f) => f.startsWith(sha16('carol@test.local')) && f.endsWith('.png'));
    assert.ok(shots.length >= 1, `截图目录: ${fs.readdirSync(shotDir)}`);
    assert.ok(fs.statSync(path.join(shotDir, shots[0])).size > 0);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('密码错误：failed / password_rejected，只请求一次不重试', async () => {
  const mock = await startMockServer({
    mode: 'open',
    accounts: { 'dave@test.local': { password: 'correct-dave-pw' } },
  });
  const dir = tempDir();
  try {
    const accounts = writeAccountsCsv(dir, BASE_HEADER, [
      { email: 'dave@test.local', password: 'wrong-dave-pw' },
    ]);
    const stateDir = path.join(dir, 'state');
    const res = await runCli([
      '--accounts', accounts, '--server', mock.url, '--state-dir', stateDir,
      '--headless', '--human-timeout', '10', '--account-timeout', '30', '--min-delay', '0', '--max-delay', '0',
    ]);
    assert.equal(res.code, 0, res.output);
    const ledger = readLedger(stateDir);
    assert.equal(ledger['dave@test.local'].status, 'failed');
    assert.equal(ledger['dave@test.local'].reason, 'password_rejected');
    assert.equal(mock.stats().passwordAttempts['dave@test.local'], 1);
    assert.equal(mock.stats().callbackCount, 0);
    assert.ok(!res.output.includes('wrong-dave-pw'));
    assert.ok(!res.output.includes('correct-dave-pw'));
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('续跑：第二次跳过 success 账号，只重试失败账号', async () => {
  const mock = await startMockServer({
    mode: 'open',
    accounts: {
      'erin@test.local': { password: 'pw-erin-1' },
      'frank@test.local': { password: 'pw-frank-1', disabled: true },
    },
  });
  const dir = tempDir();
  try {
    const accounts = writeAccountsCsv(dir, BASE_HEADER, [
      { email: 'erin@test.local', password: 'pw-erin-1' },
      { email: 'frank@test.local', password: 'pw-frank-1' },
    ]);
    const stateDir = path.join(dir, 'state');
    const args = [
      '--accounts', accounts, '--server', mock.url, '--state-dir', stateDir,
      '--headless', '--human-timeout', '10', '--account-timeout', '30', '--min-delay', '0', '--max-delay', '0',
    ];
    const first = await runCli(args);
    assert.equal(first.code, 0, first.output);
    let ledger = readLedger(stateDir);
    assert.equal(ledger['erin@test.local'].status, 'success');
    assert.equal(ledger['frank@test.local'].status, 'failed');
    assert.equal(ledger['frank@test.local'].reason, 'account_disabled');
    assert.equal(mock.stats().passwordAttempts['erin@test.local'], 1);
    assert.equal(mock.stats().passwordAttempts['frank@test.local'], 1);

    // 本人处理了账号环境后再跑
    mock.state.accounts['frank@test.local'].disabled = false;
    const second = await runCli(args);
    assert.equal(second.code, 0, second.output);
    assert.ok(second.output.includes('[skip] erin@test.local'), second.output);
    ledger = readLedger(stateDir);
    assert.equal(ledger['erin@test.local'].status, 'success');
    assert.equal(ledger['frank@test.local'].status, 'success');
    const st = mock.stats();
    assert.equal(st.passwordAttempts['erin@test.local'], 1, 'success 账号不应再次登录');
    assert.equal(st.passwordAttempts['frank@test.local'], 2);
    assert.equal(st.logins.length, 3);
    assert.equal(st.logins[0].valid, true);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('日志和 ledger 脱敏：账号密码、代理密码、验证链接 token 不出现', async () => {
  const mock = await startMockServer({
    mode: 'open',
    accounts: {
      'gina@test.local': { password: 'pw-gina-999', needsValidation: true },
      'hank@test.local': { password: 'pw-hank-888' },
    },
  });
  const dir = tempDir();
  try {
    const accounts = writeAccountsCsv(dir, BASE_HEADER, [
      { email: 'gina@test.local', password: 'pw-gina-999', proxy_url: 'http://pu:proxy-secret-pw@127.0.0.1:9' },
      { email: 'hank@test.local', password: 'pw-hank-888' },
    ]);
    const proxiesFile = path.join(dir, 'proxies.txt');
    fs.writeFileSync(proxiesFile, '# 代理表\nhttp://pu2:proxy-secret-pw2@127.0.0.1:10\n', { mode: 0o600 });
    const stateDir = path.join(dir, 'state');
    const res = await runCli([
      '--accounts', accounts, '--server', mock.url, '--state-dir', stateDir, '--proxies', proxiesFile,
      '--headless', '--human-timeout', '10', '--account-timeout', '40', '--min-delay', '0', '--max-delay', '0',
    ]);
    assert.equal(res.code, 0, res.output);
    const ledgerText = fs.readFileSync(path.join(stateDir, 'ledger.json'), 'utf8');
    const ledger = JSON.parse(ledgerText);
    assert.equal(ledger['gina@test.local'].status, 'success', ledgerText);
    assert.equal(ledger['gina@test.local'].account.hasValidationUrl, true);
    assert.equal(ledger['hank@test.local'].status, 'success', ledgerText);
    const logins = mock.stats().logins;
    assert.equal(logins.find((l) => l.email === 'gina@test.local').proxyUrl, 'http://pu:proxy-secret-pw@127.0.0.1:9');
    assert.equal(logins.find((l) => l.email === 'hank@test.local').proxyUrl, 'http://pu2:proxy-secret-pw2@127.0.0.1:10');
    assert.match(ledger['gina@test.local'].proxyHash, /^[0-9a-f]{16}$/);
    assert.match(ledger['hank@test.local'].proxyHash, /^[0-9a-f]{16}$/);
    for (const output of [res.output, ledgerText]) {
      assert.ok(!output.includes('pw-gina-999'), '泄漏账号密码');
      assert.ok(!output.includes('pw-hank-888'), '泄漏账号密码');
      assert.ok(!output.includes('proxy-secret-pw'), '泄漏代理密码');
      assert.ok(!output.includes('proxy-secret-pw2'), '泄漏代理表密码');
      assert.ok(!output.includes('SECRET-TOKEN-SHOULD-NOT-LEAK'), '泄漏验证 token');
      assert.ok(!output.includes('fixture-code-'), '泄漏回调 code');
    }
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--dry-run：只检查 CSV 和连接，不开浏览器、不建 profile', async () => {
  const mock = await startMockServer({ mode: 'open', accounts: {} });
  const dir = tempDir();
  try {
    const accounts = writeAccountsCsv(dir, BASE_HEADER, [
      { email: 'dry@test.local', password: 'pw-dry-1' },
    ]);
    const stateDir = path.join(dir, 'state');
    const res = await runCli([
      '--accounts', accounts, '--server', mock.url, '--state-dir', stateDir, '--dry-run',
    ], { timeoutMs: 15000 });
    assert.equal(res.code, 0, res.output);
    assert.ok(res.output.includes('dry-run 不打开浏览器'), res.output);
    assert.ok(res.output.includes('本机免登录模式'));
    assert.ok(!fs.existsSync(path.join(stateDir, 'profiles')));
    assert.equal(mock.stats().logins.length, 0);
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    const ledgerFile = path.join(stateDir, 'ledger.json');
    if (fs.existsSync(ledgerFile)) assert.equal(fs.statSync(ledgerFile).mode & 0o777, 0o600);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


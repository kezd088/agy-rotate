import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { assignProxies, proxyExitKey, proxyHash, proxyLabel } from '../src/proxy.mjs';
import { AgyClient } from '../src/client.mjs';
import { Ledger } from '../src/ledger.mjs';
import { tempDir, writeAccountsCsv } from './helpers.mjs';
import { parseArgs, runBatch } from '../login.mjs';
import { startMockServer } from './mock-server.mjs';

const P1 = 'http://u1:pw-one@127.0.0.1:18081';
const P2 = 'http://u2:pw-two@127.0.0.1:18082';
const P3 = 'http://u3:pw-three@127.0.0.1:18083';

const fakeLedger = (entries = {}) => ({ entries });

test('代理地址展示和出口键：不含用户名密码，出口按 host:port 算', () => {
  assert.equal(proxyLabel(P1), 'http://127.0.0.1:18081');
  assert.equal(proxyLabel('https://u:p@Proxy.Example.COM:443'), 'https://proxy.example.com');
  assert.equal(proxyLabel(''), '直连');
  assert.ok(!proxyLabel(P1).includes('pw-one') && !proxyLabel(P1).includes('u1'));
  assert.equal(proxyExitKey(P1), '127.0.0.1:18081');
  assert.equal(proxyExitKey('https://other:creds@127.0.0.1:18081'), '127.0.0.1:18081');
  assert.throws(() => proxyExitKey('socks5://u:p@127.0.0.1:1080'), /只支持 http:\/\/ 或 https:\/\//);
  assert.throws(() => proxyExitKey('nope'), /格式不对/);
  assert.match(proxyHash(P1), /^[0-9a-f]{16}$/);
  assert.notEqual(proxyHash(P1), proxyHash(P2));
});

test('分配：CSV proxy_url 优先；代理表一账号一条；--proxy 单账号可用、多账号共用报错', () => {
  const rows = [
    { email: 'a@x', proxyUrl: P1 },
    { email: 'b@x', proxyUrl: P2 },
    { email: 'c@x', proxyUrl: '' },
  ];
  const { proxies, hashes } = assignProxies({ rows, proxyList: [P3], globalProxy: 'http://u9:pw-nine@127.0.0.1:18090' });
  assert.equal(proxies.get('a@x'), P1);
  assert.equal(proxies.get('b@x'), P2);
  assert.equal(proxies.get('c@x'), P3);
  assert.equal(hashes.get('c@x'), proxyHash(P3));
  assert.ok(!hashes.get('a@x').includes('pw'));

  // 没有代理表时只用全局代理：一个账号可以
  const g = assignProxies({ rows: [{ email: 'a@x', proxyUrl: '' }], globalProxy: P1 });
  assert.equal(g.proxies.get('a@x'), P1);
  // 两个账号共用一个全局代理（同一出口）直接报错，不含密码
  assert.throws(
    () => assignProxies({ rows: [{ email: 'a@x', proxyUrl: '' }, { email: 'b@x', proxyUrl: '' }], globalProxy: P1 }),
    (err) => /同时分给了 a@x 和 b@x/.test(err.message) && !err.message.includes('pw-one') && !err.message.includes('u1'),
  );
  // 两个 CSV 行用同一出口（只换凭据也算重复）
  assert.throws(
    () => assignProxies({ rows: [{ email: 'a@x', proxyUrl: P1 }, { email: 'b@x', proxyUrl: 'https://u8:pw8@127.0.0.1:18081' }] }),
    (err) => /同时分给了 a@x 和 b@x/.test(err.message) && !err.message.includes('pw8'),
  );
  // 直连
  assert.equal(assignProxies({ rows: [{ email: 'a@x', proxyUrl: '' }] }).proxies.get('a@x'), '');
});

test('代理表按 ledger 里的哈希固定到账号：增删账号、重试都复用同一条；不够时报错', () => {
  const list = [P1, P2, P3];
  // 首次：两个账号拿到前两条
  const first = assignProxies({ rows: [{ email: 'b@x', proxyUrl: '' }, { email: 'c@x', proxyUrl: '' }], proxyList: list });
  assert.equal(first.proxies.get('b@x'), P1);
  assert.equal(first.proxies.get('c@x'), P2);
  const ledger = fakeLedger({
    'b@x': { status: 'failed', proxyHash: first.hashes.get('b@x') },
    'c@x': { status: 'success', proxyHash: first.hashes.get('c@x') },
  });
  // CSV 前面新增一个账号 a@x：b/c 仍用原来那条，a 拿剩下的 P3
  const second = assignProxies({
    rows: [{ email: 'a@x', proxyUrl: '' }, { email: 'b@x', proxyUrl: '' }, { email: 'c@x', proxyUrl: '' }],
    proxyList: list, ledger,
  });
  assert.equal(second.proxies.get('b@x'), P1);
  assert.equal(second.proxies.get('c@x'), P2);
  assert.equal(second.proxies.get('a@x'), P3);

  // 代理表不够：只用 c@x 的 P2 还在，新账号 d@x 没有可用代理
  assert.throws(
    () => assignProxies({
      rows: [{ email: 'b@x', proxyUrl: '' }, { email: 'c@x', proxyUrl: '' }, { email: 'd@x', proxyUrl: '' }],
      proxyList: [P2, P3], ledger,
    }),
    (err) => /代理表不够：d@x 没有可用代理/.test(err.message) && !err.message.includes('pw-'),
  );
  // CSV 想用已被 ledger 固定给别的账号的代理：报错不含密码
  assert.throws(
    () => assignProxies({
      rows: [{ email: 'c@x', proxyUrl: '' }, { email: 'd@x', proxyUrl: P1 }],
      proxyList: list, ledger,
    }),
    (err) => /已固定给 b@x/.test(err.message) && !err.message.includes('pw-one'),
  );
});

test('ledger 保存 proxyHash，重新加载后还在；startLogin 把代理一起发给入池接口', async () => {
  const dir = tempDir();
  try {
    const l = new Ledger(path.join(dir, 'state'));
    const h = proxyHash(P2);
    l.set('b@x', { status: 'running', proxyHash: h });
    l.set('c@x', { status: 'running', proxyHash: 'not-a-hash' });
    const l2 = new Ledger(path.join(dir, 'state'));
    assert.equal(l2.get('b@x').proxyHash, h);
    assert.equal(l2.get('c@x').proxyHash, undefined);
    assert.ok(!fs.readFileSync(path.join(dir, 'state', 'ledger.json'), 'utf8').includes('pw-two'));

    const calls = [];
    const client = new AgyClient({
      serverUrl: 'http://pool.test',
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ url: 'https://auth.test/x', state: 's1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });
    client.mode = 'open';
    await client.startLogin('b@x', '备注', P2);
    assert.deepEqual(JSON.parse(calls[0].init.body), { hint: 'b@x', note: '备注', proxyUrl: P2 });
    await client.startLogin('b@x', '备注', '');
    assert.deepEqual(JSON.parse(calls[1].init.body), { hint: 'b@x', note: '备注' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runBatch：每个账号把自己的代理交给 /api/login 并存进 ledger 哈希；重跑和新增账号时固定不变', async () => {
  const mock = await startMockServer({ mode: 'open', accounts: {} });
  const dir = tempDir();
  try {
    const proxiesFile = path.join(dir, 'proxies.txt');
    fs.writeFileSync(proxiesFile, '# 代理表\n' + [P1, P2, P3].join('\n') + '\n', { mode: 0o600 });
    const stateDir = path.join(dir, 'state');
    const args = (accounts) => parseArgs([
      '--accounts', accounts, '--server', mock.url, '--state-dir', stateDir, '--proxies', proxiesFile,
      '--min-delay', '0', '--max-delay', '0', '--min-retry-hours', '0',
    ]);
    const flow = async ({ url, proxyUrl }) => {
      const state = new URL(url).searchParams.get('state');
      await fetch(`${mock.url}/oauth-callback?state=${encodeURIComponent(state)}&code=fake-code`);
      assert.ok(proxyUrl, 'flow 也要拿到代理');
      return { status: 'callback' };
    };
    const out = [];
    // 第一轮：b@x c@x 分到前两条，失败
    const csv1 = writeAccountsCsv(dir, ['email', 'password'], [
      { email: 'b@x.test', password: 'pw-b' },
      { email: 'c@x.test', password: 'pw-c' },
    ]);
    await runBatch(args(csv1), { write: (l) => out.push(l), browserFlow: async () => ({ status: 'failed', reason: 'x' }) });
    let ledger = JSON.parse(fs.readFileSync(path.join(stateDir, 'ledger.json'), 'utf8'));
    assert.equal(ledger['b@x.test'].proxyHash, proxyHash(P1));
    assert.equal(ledger['c@x.test'].proxyHash, proxyHash(P2));

    // 第二轮：CSV 前面新增 a@x，用真回调流程；a 拿剩下的 P3，b/c 仍是原代理
    mock.state.logins.length = 0;
    const csv2 = writeAccountsCsv(dir, ['email', 'password'], [
      { email: 'a@x.test', password: 'pw-a' },
      { email: 'b@x.test', password: 'pw-b' },
      { email: 'c@x.test', password: 'pw-c' },
    ]);
    const res = await runBatch(args(csv2), { write: (l) => out.push(l), browserFlow: flow });
    assert.deepEqual(res.counts, { success: 3, needs_human: 0, failed: 0, pending: 0, running: 0 });
    const logins = mock.stats().logins;
    const byEmail = Object.fromEntries(logins.map((l) => [l.email, l.proxyUrl]));
    assert.deepEqual(byEmail, { 'a@x.test': P3, 'b@x.test': P1, 'c@x.test': P2 });
    ledger = JSON.parse(fs.readFileSync(path.join(stateDir, 'ledger.json'), 'utf8'));
    assert.equal(ledger['a@x.test'].proxyHash, proxyHash(P3));
    assert.equal(ledger['a@x.test'].status, 'success');
    const text = out.join('\n') + fs.readFileSync(path.join(stateDir, 'ledger.json'), 'utf8');
    for (const secret of ['pw-one', 'pw-two', 'pw-three', 'u1', 'u2', 'u3']) {
      assert.ok(!text.includes(secret), `泄漏代理凭据 ${secret}`);
    }
    assert.ok(out.join('\n').includes('使用代理 http://127.0.0.1:18081'));
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

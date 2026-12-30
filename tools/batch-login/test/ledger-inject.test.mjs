import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Ledger, ensureStateDir } from '../src/ledger.mjs';
import { parseArgs, runBatch } from '../login.mjs';
import { startMockServer } from './mock-server.mjs';
import { tempDir, writeAccountsCsv } from './helpers.mjs';

test('Ledger：原子写、格式、权限和汇总', () => {
  const dir = tempDir();
  try {
    const stateDir = path.join(dir, 'state');
    ensureStateDir(stateDir);
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    const l = new Ledger(stateDir);
    l.set('a@test.local', { status: 'success', reason: '', attempts: 1, lastRun: 'x', account: { email: 'a@test.local', status: 'active', hasValidationUrl: false } });
    l.set('b@test.local', { status: 'failed', reason: 'password_rejected', attempts: 2 });
    assert.equal(fs.statSync(path.join(stateDir, 'ledger.json')).mode & 0o777, 0o600);
    const data = JSON.parse(fs.readFileSync(path.join(stateDir, 'ledger.json'), 'utf8'));
    assert.equal(data['a@test.local'].status, 'success');
    assert.ok(data['a@test.local'].updatedAt);
    const summary = l.summary(['a@test.local', 'b@test.local', 'c@test.local']);
    assert.deepEqual(summary, { success: 1, needs_human: 0, failed: 1, pending: 1, running: 0 });
    const l2 = new Ledger(stateDir);
    assert.equal(l2.get('b@test.local').attempts, 2);
    assert.equal(l2.get('a@test.local').account.hasValidationUrl, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('浏览器步骤可注入：runBatch 用自定义 browserFlow（不启动 Chromium）', async () => {
  const mock = await startMockServer({
    mode: 'open',
    accounts: { 'inject@test.local': { password: 'pw-inject-1' } },
  });
  const dir = tempDir();
  try {
    const accounts = writeAccountsCsv(dir, ['email', 'password', 'recovery_email', 'note'], [
      { email: 'inject@test.local', password: 'pw-inject-1', note: 'ni' },
    ]);
    const out = [];
    let called = 0;
    const opts = parseArgs([
      '--accounts', accounts, '--server', mock.url, '--state-dir', path.join(dir, 'state'),
      '--human-timeout', '5', '--account-timeout', '10', '--min-delay', '0', '--max-delay', '0',
    ]);
    const res = await runBatch(opts, {
      write: (l) => out.push(l),
      browserFlow: async ({ url, email }) => {
        called++;
        assert.equal(email, 'inject@test.local');
        const state = new URL(url).searchParams.get('state');
        await fetch(`${mock.url}/oauth-callback?state=${encodeURIComponent(state)}&code=fake-code`);
        return { status: 'callback' };
      },
    });
    assert.equal(called, 1);
    assert.equal(res.counts.success, 1);
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'ledger.json'), 'utf8'));
    assert.equal(ledger['inject@test.local'].status, 'success');
    assert.ok(out.join('\n').includes('[success] inject@test.local'));
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

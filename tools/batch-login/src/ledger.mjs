import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const STATUSES = ['pending', 'running', 'success', 'warmup_ok', 'needs_human', 'failed'];

export function ensureStateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // 某些文件系统不支持 chmod，忽略
  }
}

export class Ledger {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.file = path.join(stateDir, 'ledger.json');
    ensureStateDir(stateDir);
    this.entries = this.#load();
  }

  #load() {
    if (!fs.existsSync(this.file)) return {};
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
      const out = {};
      for (const [email, entry] of Object.entries(data)) {
        if (entry && typeof entry === 'object') {
          out[email] = {
            status: STATUSES.includes(entry.status) ? entry.status : 'pending',
            reason: typeof entry.reason === 'string' ? entry.reason : '',
            updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '',
            attempts: Number.isFinite(entry.attempts) ? entry.attempts : 0,
            lastRun: typeof entry.lastRun === 'string' ? entry.lastRun : '',
            ...(typeof entry.proxyHash === 'string' && /^[0-9a-f]{16}$/.test(entry.proxyHash) ? { proxyHash: entry.proxyHash } : {}),
            ...(entry.account ? { account: entry.account } : {}),
          };
        }
      }
      return out;
    } catch {
      const bad = this.file + '.bad-' + Date.now();
      try {
        fs.renameSync(this.file, bad);
      } catch {
        // 忽略
      }
      return {};
    }
  }

  #write() {
    ensureStateDir(this.stateDir);
    const tmp = this.file + '.tmp-' + crypto.randomBytes(4).toString('hex');
    const data = JSON.stringify(this.entries, null, 2) + '\n';
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // 忽略
    }
    fs.renameSync(tmp, this.file);
  }

  get(email) {
    return this.entries[email];
  }

  /** 合并更新一个账号并原子写盘。 */
  set(email, patch) {
    const prev = this.entries[email] || { status: 'pending', reason: '', updatedAt: '', attempts: 0, lastRun: '' };
    this.entries[email] = { ...prev, ...patch, updatedAt: new Date().toISOString() };
    this.#write();
    return this.entries[email];
  }

  summary(emails) {
    const counts = { success: 0, needs_human: 0, failed: 0, pending: 0, running: 0 };
    if (emails) {
      for (const e of emails) {
        const st = this.entries[e]?.status || 'pending';
        counts[st] = (counts[st] || 0) + 1;
      }
    } else {
      for (const entry of Object.values(this.entries)) {
        counts[entry.status] = (counts[entry.status] || 0) + 1;
      }
    }
    return counts;
  }
}

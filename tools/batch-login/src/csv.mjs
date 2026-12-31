import fs from 'node:fs';
import { isLikelyTotpSecret } from './totp.mjs';

/** 把 CSV 文本解析成记录数组；支持引号、引号内逗号/换行、# 注释行和空行。 */
export function parseCSV(text) {
  const input = text.replace(/^\uFEFF/, '');
  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;
  let lineIsComment = false;
  let atLineStart = true;

  const pushField = () => {
    row.push(field);
    field = '';
    fieldStarted = false;
  };
  const pushRow = () => {
    pushField();
    if (row.some((v) => v.trim() !== '')) records.push(row);
    row = [];
    atLineStart = true;
    lineIsComment = false;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (atLineStart && !fieldStarted && !lineIsComment) {
      // 跳过行首空白后判断注释
      if (ch === ' ' || ch === '\t') {
        field += ch;
        continue;
      }
      if (ch === '#') {
        lineIsComment = true;
        atLineStart = false;
        continue;
      }
      atLineStart = false;
    }
    if (lineIsComment) {
      if (ch === '\n') {
        lineIsComment = false;
        row = [];
        field = '';
        fieldStarted = false;
        atLineStart = true;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }
    if (ch === ',') {
      pushField();
      fieldStarted = false;
      continue;
    }
    if (ch === '\r') continue;
    if (ch === '\n') {
      pushRow();
      continue;
    }
    field += ch;
    fieldStarted = true;
  }
  if (inQuotes) throw new Error('CSV 引号没有闭合');
  if (lineIsComment) {
    // 最后一行是注释
  } else if (field !== '' || row.length > 0 || fieldStarted) {
    pushRow();
  }
  return records;
}

/**
 * 解析账号 CSV：首行表头，按表头名取值。
 * 返回 { rows, warnings }，每行 { email, password, recoveryEmail, note, proxyUrl, totpSecret }。
 * totp_secret 列可空：填了就在两步验证页自动算并填入 6 位码（等同手机验证器 App）。
 */
export function parseAccounts(text) {
  const records = parseCSV(text);
  if (records.length === 0) throw new Error('账号 CSV 为空');
  const header = records[0].map((h) => h.trim().toLowerCase());
  const idx = (name) => header.indexOf(name);
  const emailIdx = idx('email');
  const passwordIdx = idx('password');
  if (emailIdx < 0 || passwordIdx < 0) {
    throw new Error('账号 CSV 表头必须包含 email 和 password（当前表头: ' + header.join(',') + '）');
  }
  const recoveryIdx = idx('recovery_email');
  const noteIdx = idx('note');
  const proxyIdx = idx('proxy_url');
  const totpIdx = idx('totp_secret') >= 0 ? idx('totp_secret') : idx('totp');
  const warnings = [];
  const seen = new Set();
  const rows = [];
  for (let r = 1; r < records.length; r++) {
    const rec = records[r];
    const cell = (i) => (i >= 0 && i < rec.length ? rec[i].trim() : '');
    const email = cell(emailIdx);
    const password = passwordIdx < rec.length ? rec[passwordIdx] : '';
    if (!email) throw new Error(`CSV 第 ${r + 1} 条缺少 email`);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error(`CSV 第 ${r + 1} 条 email 格式不对: ${email}`);
    }
    if (!password) throw new Error(`CSV 第 ${r + 1} 条 (${email}) 缺少 password`);
    if (rec.length > header.length) {
      warnings.push(`CSV 第 ${r + 1} 条列数多于表头，多出的列已忽略`);
    }
    const key = email.toLowerCase();
    if (seen.has(key)) throw new Error(`CSV 里 email 重复: ${email}`);
    seen.add(key);
    rows.push({
      email,
      password,
      recoveryEmail: cell(recoveryIdx),
      note: cell(noteIdx),
      proxyUrl: cell(proxyIdx),
      totpSecret: (() => {
        const t = cell(totpIdx).replace(/[\s-]+/g, '').toUpperCase();
        if (t && !isLikelyTotpSecret(t)) throw new Error(`CSV 第 ${r + 1} 条 (${email}) 的 totp_secret 不是合法的 base32 密钥`);
        return t;
      })(),
    });
  }
  if (rows.length === 0) throw new Error('账号 CSV 没有数据行');
  return { rows, warnings };
}

/** 解析代理表：每行一个 http(s)://[user:pass@]host:port，忽略空行和 # 注释。 */
export function parseProxyList(text) {
  const list = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    let u;
    try {
      u = new URL(line);
    } catch {
      throw new Error(`代理表第 ${i + 1} 行格式不对`);
    }
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) {
      throw new Error(`代理表第 ${i + 1} 行只支持 http:// 或 https:// 代理`);
    }
    list.push(line);
  }
  if (list.length === 0) throw new Error('代理表没有内容');
  return list;
}

export function loadProxiesFile(path) {
  const st = fs.statSync(path);
  const warnings = [];
  if ((st.mode & 0o077) !== 0) {
    warnings.push(`代理表权限过宽（${(st.mode & 0o777).toString(8)}），建议 chmod 600，且不要放进 Git`);
  }
  return { proxies: parseProxyList(fs.readFileSync(path, 'utf8')), warnings };
}

export function loadAccountsFile(path) {
  const st = fs.statSync(path);
  const warnings = [];
  if ((st.mode & 0o077) !== 0) {
    warnings.push(`账号 CSV 权限过宽（${(st.mode & 0o777).toString(8)}），建议 chmod 600，且不要放进 Git`);
  }
  const { rows, warnings: w2 } = parseAccounts(fs.readFileSync(path, 'utf8'));
  return { rows, warnings: [...warnings, ...w2] };
}

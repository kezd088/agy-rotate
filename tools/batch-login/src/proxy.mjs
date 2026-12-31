// 账号代理的分配：一个出口（host:port）只给一个账号，代理表里的绑定按账号固定并记在 ledger 的哈希里。
// 凭据只在进程内使用，日志、报错、ledger 只出现不含用户名密码的 proxyLabel。
import crypto from 'node:crypto';

export function proxyLabel(proxyUrl) {
  if (!proxyUrl) return '直连';
  try {
    const u = new URL(proxyUrl);
    return `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}`;
  } catch {
    return '（地址无法解析）';
  }
}

/** 校验代理地址，返回出口键 host:port（忽略协议和凭据）。 */
export function proxyExitKey(proxyUrl) {
  const u = validateProxy(proxyUrl);
  return `${u.hostname.toLowerCase()}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
}

/** 代理地址的不可逆指纹（前 16 位十六进制），用来把代理表里的某条代理固定给账号。 */
export function proxyHash(proxyUrl) {
  return crypto.createHash('sha256').update(String(proxyUrl)).digest('hex').slice(0, 16);
}

function validateProxy(proxyUrl, what = '代理地址') {
  let u;
  try {
    u = new URL(proxyUrl);
  } catch {
    throw new Error(`${what}格式不对：${proxyLabel(proxyUrl)}`);
  }
  if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) {
    throw new Error(`${what}只支持 http:// 或 https://：${proxyLabel(proxyUrl)}`);
  }
  return u;
}

/**
 * 给每个账号定一条登录用的代理。优先级：CSV 的 proxy_url 列 > 代理表（按 ledger 里记的 proxyHash 固定复用，
 * 新账号取第一条没被其他账号占用的）> --proxy 全局代理 > 直连。
 * 同一个出口（host:port）不能分给两个账号，代理表不够或出口重复时抛错。
 * 返回 { proxies: Map<email, 完整代理地址>, hashes: Map<email, proxyHash> }。
 */
export function assignProxies({ rows, proxyList = [], ledger = null, globalProxy = '' }) {
  const norm = (e) => String(e || '').trim().toLowerCase();
  for (const p of proxyList) validateProxy(p, '代理表里的代理');
  if (globalProxy) validateProxy(globalProxy, '--proxy 的代理');
  const listHashes = proxyList.map((p) => proxyHash(p));

  // 账本里已固定的绑定：hash -> email（按邮箱小写比较）
  const reserved = new Map();
  if (ledger) {
    for (const [email, entry] of Object.entries(ledger.entries || {})) {
      if (entry && typeof entry.proxyHash === 'string' && entry.proxyHash) reserved.set(entry.proxyHash, norm(email));
    }
  }

  const proxies = new Map();
  const hashes = new Map();
  const exitOwners = new Map(); // 出口键 -> 邮箱
  const claimedExits = new Set(); // CSV / 全局代理占用的出口键，代理表分配时避开

  for (const row of rows) {
    const email = row.email;
    const who = norm(email);
    let proxyUrl = '';
    if (row.proxyUrl) {
      validateProxy(row.proxyUrl, `${email} 的 proxy_url`);
      proxyUrl = row.proxyUrl;
      const h = proxyHash(proxyUrl);
      const owner = reserved.get(h);
      if (owner && owner !== who) throw new Error(`代理 ${proxyLabel(proxyUrl)} 已固定给 ${owner}，不能再给 ${email} 用`);
      reserved.set(h, who);
      claimedExits.add(proxyExitKey(proxyUrl));
    } else if (proxyList.length > 0) {
      const prevHash = (typeof ledger?.get === 'function' ? ledger.get(email) : ledger?.entries?.[email])?.proxyHash || '';
      let idx = -1;
      if (prevHash) {
        const i = listHashes.indexOf(prevHash);
        if (i >= 0 && (!reserved.has(prevHash) || reserved.get(prevHash) === who)) idx = i;
      }
      if (idx < 0) {
        for (let i = 0; i < proxyList.length; i++) {
          const h = listHashes[i];
          if (reserved.has(h) && reserved.get(h) !== who) continue;
          if (claimedExits.has(proxyExitKey(proxyList[i]))) continue;
          idx = i;
          break;
        }
      }
      if (idx < 0) {
        throw new Error(`代理表不够：${email} 没有可用代理（每个账号要一条独立代理，代理表共 ${proxyList.length} 条）`);
      }
      proxyUrl = proxyList[idx];
      reserved.set(listHashes[idx], who);
      claimedExits.add(proxyExitKey(proxyUrl));
    } else if (globalProxy) {
      proxyUrl = globalProxy;
      claimedExits.add(proxyExitKey(globalProxy));
    }
    if (proxyUrl) {
      const key = proxyExitKey(proxyUrl);
      const owner = exitOwners.get(key);
      if (owner && owner !== who) {
        throw new Error(`代理 ${proxyLabel(proxyUrl)} 同时分给了 ${owner} 和 ${email}：每个账号要用独立代理，请给每个账号单独配置`);
      }
      exitOwners.set(key, who);
      hashes.set(email, proxyHash(proxyUrl));
    }
    proxies.set(email, proxyUrl);
  }
  return { proxies, hashes };
}

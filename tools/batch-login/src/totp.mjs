// 本地 TOTP（RFC 6238，HMAC-SHA1、6 位、30 秒）：从账号的 2FA 密钥算当前 6 位码。
// 等同手机验证器 App 的计算，不联网、不调用第三方打码服务。
import crypto from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** 把 base32 密钥（可含空格、连字符、小写、= 填充）解成字节。 */
export function base32Decode(input) {
  const s = String(input || '').toUpperCase().replace(/[\s-]+/g, '').replace(/=+$/, '');
  if (!s) throw new Error('TOTP 密钥为空');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('TOTP 密钥不是合法的 base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (out.length === 0) throw new Error('TOTP 密钥太短');
  return Buffer.from(out);
}

export function totpCode(secret, { digits = 6, step = 30, at = Date.now() } = {}) {
  const key = typeof secret === 'string' ? base32Decode(secret) : secret;
  const counter = Math.floor(at / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', key).update(buf).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/** 当前码还要多久过期（毫秒）。 */
export function totpRemainingMs({ step = 30, at = Date.now() } = {}) {
  return step * 1000 - (at % (step * 1000));
}

export function isLikelyTotpSecret(s) {
  try {
    base32Decode(s);
    return true;
  } catch {
    return false;
  }
}

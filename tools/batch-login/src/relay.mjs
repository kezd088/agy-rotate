// 本地免密代理中转：Chromium 的命令行 --proxy-server 不支持 user:pass 认证，
// 这里在 127.0.0.1 起一个中转，替它向上游代理补 Proxy-Authorization，之后纯字节转发。
import net from 'node:net';
import tls from 'node:tls';

function headerEnd(buf) {
  const i = buf.indexOf('\r\n\r\n');
  return i < 0 ? -1 : i + 4;
}

export function startProxyRelay(proxyUrl) {
  let u;
  try {
    u = new URL(proxyUrl);
  } catch {
    throw new Error('proxy_url 格式不对');
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error('代理中转只支持 http:// 或 https:// 代理');
  }
  const upstreamHost = u.hostname;
  const upstreamPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  const useTls = u.protocol === 'https:';
  const auth = u.username
    ? 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')
    : '';

  const sockets = new Set();
  const track = (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => { try { s.destroy(); } catch { /* 忽略 */ } });
    return s;
  };
  const connectUpstream = () =>
    new Promise((resolve, reject) => {
      const s = useTls
        ? tls.connect({ host: upstreamHost, port: upstreamPort, servername: upstreamHost })
        : net.connect(upstreamPort, upstreamHost);
      s.once(useTls ? 'secureConnect' : 'connect', () => resolve(track(s)));
      s.once('error', reject);
    });

  const server = net.createServer((client) => {
    track(client);
    let buf = Buffer.alloc(0);
    let handOff = false;
    const onData = async (chunk) => {
      if (handOff) return;
      buf = Buffer.concat([buf, chunk]);
      const end = headerEnd(buf);
      if (end < 0) {
        if (buf.length > 64 * 1024) client.destroy();
        return;
      }
      handOff = true;
      client.off('data', onData);
      const head = buf.subarray(0, end).toString('latin1');
      const rest = buf.subarray(end);
      const lines = head.split('\r\n');
      const [method, target] = lines[0].split(' ');
      let upstream;
      try {
        upstream = await connectUpstream();
      } catch {
        client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        return;
      }
      if (method === 'CONNECT') {
        upstream.write(
          `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`,
        );
        let resp = Buffer.alloc(0);
        const onResp = (d) => {
          resp = Buffer.concat([resp, d]);
          const e = headerEnd(resp);
          if (e < 0) return;
          upstream.off('data', onResp);
          const status = resp.subarray(0, e).toString('latin1').split('\r\n')[0];
          const leftover = resp.subarray(e);
          if (/^HTTP\/1\.[01] 200/.test(status)) {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (leftover.length) client.write(leftover);
            client.pipe(upstream);
            upstream.pipe(client);
            client.resume();
          } else {
            client.end(resp.subarray(0, e));
            upstream.destroy();
          }
        };
        upstream.on('data', onResp);
        upstream.on('close', () => client.destroy());
        client.on('close', () => upstream.destroy());
      } else {
        // 明文 HTTP：去掉客户端自带的代理认证头，补上我们的
        const out = [];
        for (const line of lines.slice(1)) {
          if (/^proxy-authorization:/i.test(line)) continue;
          out.push(line);
        }
        if (auth) out.push(`Proxy-Authorization: ${auth}`);
        upstream.write(lines[0] + '\r\n' + out.join('\r\n') + '\r\n\r\n');
        if (rest.length) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
      }
    };
    client.on('data', onData);
    client.on('close', () => { handOff = true; });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () =>
          new Promise((r) => {
            for (const s of sockets) {
              try { s.destroy(); } catch { /* 忽略 */ }
            }
            server.close(() => r());
          }),
      });
    });
  });
}

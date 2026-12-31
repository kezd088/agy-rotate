// 扩展 background：替内容脚本访问本机控制服务（扩展源不受页面 CORS / 私有网络限制）。
importScripts('config.js');

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const c = self.__AGY_CONTROL__;
  if (!msg || !c) {
    sendResponse({ error: 'no_config' });
    return false;
  }
  if (msg.type === 'getJob') {
    fetch(`${c.base}/job?token=${encodeURIComponent(c.token)}`, { cache: 'no-store' })
      .then((r) => r.json())
      .then((j) => sendResponse(j))
      .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
    return true;
  }
  if (msg.type === 'totp') {
    const last = msg.last ? `&last=${encodeURIComponent(msg.last)}` : '';
    fetch(`${c.base}/totp?token=${encodeURIComponent(c.token)}${last}`, { cache: 'no-store' })
      .then((r) => r.json())
      .then((j) => sendResponse(j))
      .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
    return true;
  }
  if (msg.type === 'event') {
    fetch(`${c.base}/event?token=${encodeURIComponent(c.token)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(msg.data || {}),
    })
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
    return true;
  }
  return false;
});

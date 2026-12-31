// 扩展 background：替内容脚本访问本机控制服务（扩展源不受页面 CORS / 私有网络限制）。
// 控制服务地址固定：真 Chrome 只能通过 profile 里登记的未打包扩展加载本扩展，
// 不能每轮改写扩展目录里的配置，所以端口写死；服务端按自定义请求头认本扩展的 ID。
const AGY_CONTROL_BASE = 'http://127.0.0.1:43917';
// 未打包扩展 ID = 扩展目录绝对路径算出来的固定 ID；控制服务按这个请求头认本扩展（网页带不上自定义头）
const AGY_HEADERS = { 'x-agy-extension': 'ipngnbjabjdlpnegekaigbokachafhnc' };

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg) {
    sendResponse({ error: 'no_config' });
    return false;
  }
  if (msg.type === 'getJob') {
    fetch(`${AGY_CONTROL_BASE}/job`, { cache: 'no-store', headers: AGY_HEADERS })
      .then((r) => r.json())
      .then((j) => sendResponse(j))
      .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
    return true;
  }
  if (msg.type === 'totp') {
    const last = msg.last ? `?last=${encodeURIComponent(msg.last)}` : '';
    fetch(`${AGY_CONTROL_BASE}/totp${last}`, { cache: 'no-store', headers: AGY_HEADERS })
      .then((r) => r.json())
      .then((j) => sendResponse(j))
      .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
    return true;
  }
  if (msg.type === 'event') {
    fetch(`${AGY_CONTROL_BASE}/event`, {
      method: 'POST',
      headers: { ...AGY_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify(msg.data || {}),
    })
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
    return true;
  }
  return false;
});

package web

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/upstream"
)

const (
	webProxyA = "http://user1:PWSECRET1@127.0.0.1:18081"
	webProxyB = "http://user2:PWSECRET2@127.0.0.1:18082"
)

func noPassword(t *testing.T, body string, secrets ...string) {
	t.Helper()
	for _, s := range secrets {
		if strings.Contains(body, s) {
			t.Fatalf("响应里出现了代理凭据 %q：%s", s, body)
		}
	}
}

// 授权链接带 proxyUrl：换码和入池都用它，成功后传进 AddAccount；不带时保持空。
func TestLoginCarriesProxyToExchangeAndAddAccount(t *testing.T) {
	e := newEnv(t, nil)
	state, _ := e.startLogin(t, `{"proxyUrl":" `+webProxyA+` ","note":"走代理"}`)
	rec := e.do("GET", "/oauth-callback?state="+url.QueryEscape(state)+"&code=4%2Fabc", "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("回调：%d %s", rec.Code, rec.Body.String())
	}
	if e.oauth.exchangeProxy != webProxyA {
		t.Fatalf("Exchange 没收到账号代理：%q", e.oauth.exchangeProxy)
	}
	if e.ctl.addProxy != webProxyA || e.ctl.addCtxProxy != webProxyA {
		t.Fatalf("AddAccount 参数 proxyURL=%q ctx=%q", e.ctl.addProxy, e.ctl.addCtxProxy)
	}
	noPassword(t, rec.Body.String(), "PWSECRET1", "user1")

	// 不带 proxyUrl：空
	e2 := newEnv(t, nil)
	state, _ = e2.startLogin(t, `{}`)
	if rec := e2.callback("state=" + url.QueryEscape(state) + "&code=4%2Fabc"); rec.Code != http.StatusOK {
		t.Fatalf("回调：%d %s", rec.Code, rec.Body.String())
	}
	if e2.oauth.exchangeProxy != "" || e2.ctl.addProxy != "" || e2.ctl.addCtxProxy != "" {
		t.Fatalf("不带代理时不该有账号代理：%q %q %q", e2.oauth.exchangeProxy, e2.ctl.addProxy, e2.ctl.addCtxProxy)
	}
}

// 贴码路径同样带代理换码；格式不对 400，且带密码的怪地址不回显密码。
func TestLoginProxyPastedCodeAndBadFormat(t *testing.T) {
	e := newManualEnv(t)
	state, _ := e.startLogin(t, `{"proxyUrl":"`+webProxyB+`"}`)
	rec := e.do("POST", "/api/login/"+url.PathEscape(state)+"/code", `{"code":"4/abc"}`, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("贴码：%d %s", rec.Code, rec.Body.String())
	}
	if e.oauth.exchangeProxy != webProxyB || e.ctl.addProxy != webProxyB || e.ctl.addCtxProxy != webProxyB {
		t.Fatalf("贴码换码没走代理：ctx=%q add=%q ctxAdd=%q", e.oauth.exchangeProxy, e.ctl.addProxy, e.ctl.addCtxProxy)
	}
	if e.oauth.exchanges != 1 {
		t.Fatalf("Exchange 调用次数 %d", e.oauth.exchanges)
	}
	noPassword(t, rec.Body.String(), "PWSECRET2", "user2")

	for _, body := range []string{
		`{"proxyUrl":"not-a-proxy"}`,
		`{"proxyUrl":"http://user9:PWSECRET1@127.0.0.1"}`,
		`{"proxyUrl":"socks5://user9:PWSECRET1@127.0.0.1:1080"}`,
	} {
		rec := e.do("POST", "/api/login", body, true)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("格式不对应 400：%d %s", rec.Code, rec.Body.String())
		}
		noPassword(t, rec.Body.String(), "PWSECRET1", "user9")
	}
	if e.oauth.exchanges != 1 {
		t.Fatalf("格式不对不该去换令牌")
	}
}

// POST /api/accounts/{email}/proxy：先探测，连不上不保存；成功后调 SetProxy；空串直接清掉不探测。
func TestSetProxyRoute(t *testing.T) {
	var probes []string
	probeErr := error(nil)
	e := newEnv(t, func(c *Config) {
		c.ProbeProxy = func(ctx context.Context, proxyURL string) error {
			probes = append(probes, proxyURL)
			return probeErr
		}
	})
	target := "/api/accounts/a%40example.com/proxy"

	// 缺字段、格式不对：400，不探测不保存
	for _, body := range []string{`{}`, `{"proxyUrl":null}`, `{"proxyUrl":"bad"}`, `{"proxyUrl":"http://user9:PWSECRET1@127.0.0.1"}`} {
		rec := e.do("POST", target, body, true)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s 应 400：%d %s", body, rec.Code, rec.Body.String())
		}
		noPassword(t, rec.Body.String(), "PWSECRET1", "user9")
	}
	// 没带 CSRF 头：403
	if rec := e.do("POST", target, `{"proxyUrl":"`+webProxyA+`"}`, false); rec.Code != http.StatusForbidden {
		t.Fatalf("不带 CSRF 头应 403：%d", rec.Code)
	}
	if len(probes) != 0 || len(e.ctl.setProxies) != 0 {
		t.Fatalf("无效输入不该探测或保存：probes=%v set=%v", probes, e.ctl.setProxies)
	}

	// 探测失败：400「代理连不上」，不保存，不回显密码；探测收到的是回调里的 proxyUrl
	probeErr = &upstream.ProxyError{Err: errors.New("连接上游代理：dial tcp 127.0.0.1:18081: connect: connection refused")}
	rec := e.do("POST", target, `{"proxyUrl":" `+webProxyA+` "}`, true)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "代理连不上") {
		t.Fatalf("探测失败应 400 代理连不上：%d %s", rec.Code, rec.Body.String())
	}
	noPassword(t, rec.Body.String(), "PWSECRET1", "user1")
	if len(probes) != 1 || probes[0] != webProxyA {
		t.Fatalf("ProbeProxy 收到 %v", probes)
	}
	if len(e.ctl.setProxies) != 0 {
		t.Fatalf("探测失败不该保存：%v", e.ctl.setProxies)
	}

	// 探测通过：保存
	probeErr = nil
	rec = e.do("POST", target, `{"proxyUrl":" `+webProxyA+` "}`, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("保存代理：%d %s", rec.Code, rec.Body.String())
	}
	noPassword(t, rec.Body.String(), "PWSECRET1", "user1")
	if len(probes) != 2 || probes[1] != webProxyA {
		t.Fatalf("保存前应再探测一次：%v", probes)
	}
	if len(e.ctl.setProxies) != 1 || e.ctl.setProxies[0] != "a@example.com="+webProxyA {
		t.Fatalf("SetProxy 调用不对：%v", e.ctl.setProxies)
	}

	// 空串：直接清掉，不探测
	rec = e.do("POST", target, `{"proxyUrl":"  "}`, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("清代理：%d %s", rec.Code, rec.Body.String())
	}
	if len(probes) != 2 {
		t.Fatalf("空串不该探测：%v", probes)
	}
	if len(e.ctl.setProxies) != 2 || e.ctl.setProxies[1] != "a@example.com=" {
		t.Fatalf("清代理的 SetProxy 调用不对：%v", e.ctl.setProxies)
	}

	// SetProxy 返回 ErrInvalid（比如出口已被别的账号占用）：400
	e.ctl.setProxyErr = errors.Join(model.ErrInvalid, errors.New("代理 http://127.0.0.1:18082 已绑定账号 b@example.com"))
	rec = e.do("POST", target, `{"proxyUrl":"`+webProxyB+`"}`, true)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("SetProxy 冲突应 400：%d %s", rec.Code, rec.Body.String())
	}
	noPassword(t, rec.Body.String(), "PWSECRET2", "user2")
}

// 状态接口的代理字段只有协议、主机和端口。
func TestStateProxyFieldHidesCredentials(t *testing.T) {
	e := newEnv(t, nil)
	e.ctl.state = model.State{Accounts: []model.AccountView{{Email: "a@example.com", Proxy: model.ProxyLabel(webProxyA), ProxyError: "连接上游代理失败"}}}
	rec := e.do("GET", "/api/state", "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("/api/state：%d", rec.Code)
	}
	noPassword(t, rec.Body.String(), "PWSECRET1", "user1")
	if !strings.Contains(rec.Body.String(), `"proxy":"http://127.0.0.1:18081"`) || !strings.Contains(rec.Body.String(), `"proxyError":"连接上游代理失败"`) {
		t.Fatalf("/api/state 缺少代理字段：%s", rec.Body.String())
	}
}

package egress_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/egress"
	"github.com/riba2534/agy-rotate/internal/googleapi"
	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/pool"
	"github.com/riba2534/agy-rotate/internal/proxy"
	"github.com/riba2534/agy-rotate/internal/store"
	"github.com/riba2534/agy-rotate/internal/upstream"
	"github.com/riba2534/agy-rotate/internal/web"
)

// 本文件的假代理、假 Google 都用本机端口，不连外网、不用真账号和真代理。
// 所有假 Google 地址的主机名都是不能解析的 gemini.test：只有走代理才能到达，直连一定失败。

const (
	googleHost = "gemini.test"
	pass1      = "PW-SECRET-1"
	pass2      = "PW-SECRET-2"
	pass3      = "PW-SECRET-3"
)

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// countingRT 记录有没有请求绕过按账号代理的出口（例如回退到全局 Transport 或直连）。
type countingRT struct {
	n atomic.Int32
}

func (c *countingRT) RoundTrip(*http.Request) (*http.Response, error) {
	c.n.Add(1)
	return nil, errors.New("测试禁止：请求没有走账号代理")
}

// fakeProxy 是最小的 CONNECT 代理：记录 CONNECT 目标和隧道里双向经过的字节，可随时模拟断线
// （断线时连同已建立的隧道一起掐断，像真实代理进程挂掉那样）。
type fakeProxy struct {
	target string
	srv    *httptest.Server

	mu       sync.Mutex
	connects []string
	tunnel   bytes.Buffer
	conns    map[net.Conn]struct{}
	down     atomic.Bool
}

func newFakeProxy(t *testing.T, target string) *fakeProxy {
	t.Helper()
	p := &fakeProxy{target: target, conns: map[net.Conn]struct{}{}}
	p.srv = httptest.NewServer(http.HandlerFunc(p.serve))
	t.Cleanup(p.srv.Close)
	return p
}

func (p *fakeProxy) serve(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodConnect {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	p.mu.Lock()
	p.connects = append(p.connects, r.Host)
	p.mu.Unlock()
	if p.down.Load() {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	up, err := net.Dial("tcp", p.target)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	conn, _, err := http.NewResponseController(w).Hijack()
	if err != nil {
		up.Close()
		return
	}
	p.mu.Lock()
	p.conns[conn] = struct{}{}
	p.mu.Unlock()
	io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n")
	go func() {
		defer func() {
			conn.Close()
			up.Close()
			p.mu.Lock()
			delete(p.conns, conn)
			p.mu.Unlock()
		}()
		buf := make([]byte, 32<<10)
		for {
			n, err := conn.Read(buf)
			if n > 0 {
				p.mu.Lock()
				p.tunnel.Write(buf[:n])
				p.mu.Unlock()
				up.Write(buf[:n])
			}
			if err != nil {
				return
			}
		}
	}()
	go func() {
		defer conn.Close()
		io.Copy(conn, up)
	}()
}

// setDown 模拟代理进程断掉或恢复：断掉时拒绝新的 CONNECT 并掐断已有隧道。
func (p *fakeProxy) setDown(down bool) {
	p.down.Store(down)
	if !down {
		return
	}
	p.mu.Lock()
	conns := make([]net.Conn, 0, len(p.conns))
	for c := range p.conns {
		conns = append(conns, c)
	}
	p.mu.Unlock()
	for _, c := range conns {
		c.Close()
	}
}

func (p *fakeProxy) urlWithCreds(user, pass string) string {
	u, _ := url.Parse(p.srv.URL)
	u.User = url.UserPassword(user, pass)
	return u.String()
}

func (p *fakeProxy) label() string {
	u, _ := url.Parse(p.srv.URL)
	return "http://" + u.Host
}

func (p *fakeProxy) connectCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.connects)
}

func (p *fakeProxy) saw(sub string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return strings.Contains(p.tunnel.String(), sub)
}

func (p *fakeProxy) count(sub string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return strings.Count(p.tunnel.String(), sub)
}

type googleHit struct {
	path string
	auth string
	form url.Values
	host string
}

// fakeGoogle 假 Google：令牌、Cloud Code、额度和代理探测。请求里的令牌带着账号邮箱（at-<email>-<n>）。
type fakeGoogle struct {
	srv *httptest.Server

	mu   sync.Mutex
	hits []googleHit
	seq  int
}

func newFakeGoogle(t *testing.T) *fakeGoogle {
	t.Helper()
	g := &fakeGoogle{}
	g.srv = httptest.NewServer(http.HandlerFunc(g.serve))
	t.Cleanup(g.srv.Close)
	return g
}

func (g *fakeGoogle) serve(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	form, _ := url.ParseQuery(string(body))
	g.mu.Lock()
	g.hits = append(g.hits, googleHit{path: r.URL.Path, auth: r.Header.Get("Authorization"), form: form, host: r.Host})
	g.seq++
	seq := g.seq
	g.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	switch r.URL.Path {
	case "/token":
		var email string
		if form.Get("grant_type") == "authorization_code" {
			email = strings.TrimPrefix(form.Get("code"), "code-")
		} else {
			email = strings.TrimPrefix(form.Get("refresh_token"), "rt-")
		}
		if email == "" || email == "bad" {
			w.WriteHeader(http.StatusBadRequest)
			io.WriteString(w, `{"error":"invalid_grant"}`)
			return
		}
		id := base64.RawURLEncoding.EncodeToString([]byte(`{"email":"` + email + `"}`))
		json.NewEncoder(w).Encode(map[string]any{
			"access_token":  emailToken(email, seq),
			"refresh_token": "rt-" + email,
			"expires_in":    3600,
			"id_token":      "x." + id + ".x",
		})
	case "/v1internal:loadCodeAssist":
		email := emailFromAuth(r.Header.Get("Authorization"))
		if email == "" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{
			"cloudaicompanionProject": "proj-" + email,
			"currentTier":             map[string]string{"id": "g1-pro-tier", "name": "Gemini Code Assist Pro"},
			"paidTier":                map[string]string{"id": "g1-pro-tier", "name": "Google AI Pro"},
		})
	case "/v1internal:retrieveUserQuotaSummary":
		if emailFromAuth(r.Header.Get("Authorization")) == "" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		reset := time.Now().Add(5 * time.Hour).UTC().Format(time.RFC3339)
		json.NewEncoder(w).Encode(map[string]any{"groups": []map[string]any{
			{"displayName": "Gemini Models", "buckets": []map[string]any{
				{"bucketId": "gemini-5h", "window": "5h", "resetTime": reset, "remainingFraction": 1},
				{"bucketId": "gemini-weekly", "window": "weekly", "resetTime": reset, "remainingFraction": 1},
			}},
			{"displayName": "Claude and GPT models", "buckets": []map[string]any{
				{"bucketId": "3p-5h", "window": "5h", "resetTime": reset, "remainingFraction": 1},
				{"bucketId": "3p-weekly", "window": "weekly", "resetTime": reset, "remainingFraction": 1},
			}},
		}})
	case "/probe":
		io.WriteString(w, `{"ok":true}`)
	default:
		io.WriteString(w, `{"response":{"ok":true}}`)
	}
}

func emailToken(email string, seq int) string {
	return "at-" + email + "-" + itoa(seq)
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

// emailFromAuth 从 "Bearer at-<email>-<序号>" 里取邮箱。
func emailFromAuth(h string) string {
	s, ok := strings.CutPrefix(h, "Bearer at-")
	if !ok {
		return ""
	}
	i := strings.LastIndex(s, "-")
	if i <= 0 {
		return ""
	}
	return s[:i]
}

func (g *fakeGoogle) hitsOf(path string) []googleHit {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []googleHit
	for _, h := range g.hits {
		if h.path == path {
			out = append(out, h)
		}
	}
	return out
}

func (g *fakeGoogle) auths(path string) []string {
	var out []string
	for _, h := range g.hitsOf(path) {
		out = append(out, emailFromAuth(h.auth))
	}
	return out
}

// waitRequests 等到账号池把 n 次请求都记进请求表（成功的回报在响应写完后才落账）。
func (e *env) waitRequests(t *testing.T, n int) {
	t.Helper()
	eventually(t, "请求记录落账", func() bool {
		counts, err := e.st.RequestCounts(context.Background(), time.Now().Add(-24*time.Hour))
		if err != nil {
			return false
		}
		total := 0
		for _, c := range counts {
			total += c.Total
		}
		return total >= n
	})
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !cond() {
		t.Fatalf("等待超时：%s", what)
	}
}

type env struct {
	t      *testing.T
	st     *store.Store
	p      *pool.Pool
	api    *googleapi.Client
	exits  *egress.Resolver
	google *fakeGoogle
	p1     *fakeProxy
	p2     *fakeProxy
	direct *countingRT
	global atomic.Int32 // 走全局默认出口（没配账号代理时的出口）的次数
	logs   *syncBuffer
	proxy  *httptest.Server // 转发请求用的本机代理
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{t: t, logs: &syncBuffer{}, direct: &countingRT{}}
	e.google = newFakeGoogle(t)
	target := strings.TrimPrefix(e.google.srv.URL, "http://")
	e.p1 = newFakeProxy(t, target)
	e.p2 = newFakeProxy(t, target)

	e.exits = egress.New(func(ctx context.Context, network, addr string) (net.Conn, error) {
		e.global.Add(1)
		return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", target)
	})
	e.exits.ProbeURL = "http://" + googleHost + "/probe"
	e.api = googleapi.NewWithOAuthProfile("cid", "csecret")
	e.api.TokenURL = "http://" + googleHost + "/token"
	e.api.CloudBase = "http://" + googleHost
	e.api.HTTP = &http.Client{Transport: e.direct}
	e.api.HTTPFor = e.exits.GoogleClient

	st, err := store.Open(filepath.Join(t.TempDir(), "agy.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	for i, email := range []string{"a@x", "b@x"} {
		proxyURL := e.p1.urlWithCreds("user1", pass1)
		if i == 1 {
			proxyURL = e.p2.urlWithCreds("user2", pass2)
		}
		if err := st.UpsertAccount(context.Background(), model.Account{
			Email: email, RefreshToken: "rt-" + email, Project: "proj-" + email,
			Status: model.StatusActive, Enabled: true, Note: email, ProxyURL: proxyURL, CreatedAt: time.Now(),
		}); err != nil {
			t.Fatal(err)
		}
	}
	e.st = st
	e.p, err = pool.New(st, e.api, pool.Config{ExitCloser: e.exits.CloseIdle},
		slog.New(slog.NewTextHandler(e.logs, nil)))
	if err != nil {
		t.Fatal(err)
	}
	e.proxy = httptest.NewServer(proxy.New(proxy.Config{
		Rotator:      e.p,
		UpstreamURL:  func(string) string { return "http://" + googleHost },
		Transport:    e.direct,
		TransportFor: e.exits.ForwardTransport,
		Log:          slog.New(slog.NewTextHandler(e.logs, nil)),
	}))
	t.Cleanup(e.proxy.Close)
	return e
}

// chat 通过本机转发代理发一个推理请求，返回状态码和响应体。
func (e *env) chat(t *testing.T) (int, string) {
	t.Helper()
	client := &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: 10 * time.Second}
	t.Cleanup(client.CloseIdleConnections)
	resp, err := client.Post(e.proxy.URL+"/v1internal:streamGenerateContent",
		"application/json", strings.NewReader(`{"model":"gemini-2.5-pro"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func (e *env) accountView(t *testing.T, email string) model.AccountView {
	t.Helper()
	s, err := e.p.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range s.Accounts {
		if a.Email == email {
			return a
		}
	}
	t.Fatalf("状态里没有 %s", email)
	return model.AccountView{}
}

// 两个账号配两个代理：换令牌、查额度、对话各自只到自己的代理，交替请求也不串。
func TestTwoAccountsTwoProxiesStaySeparate(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()

	// 第一次检查：令牌为空，先走账号自己的代理刷新令牌，再查订阅和额度
	for _, email := range []string{"a@x", "b@x"} {
		if err := e.p.Recheck(ctx, email); err != nil {
			t.Fatalf("Recheck(%s): %v", email, err)
		}
	}
	// 交替强制刷新令牌（走账号自己的代理）
	for range 3 {
		for _, email := range []string{"a@x", "b@x"} {
			if _, err := e.p.Token(ctx, email, true); err != nil {
				t.Fatalf("Token(%s): %v", email, err)
			}
		}
	}
	// 交替查额度
	for range 3 {
		for _, email := range []string{"a@x", "b@x"} {
			if err := e.p.RefreshQuota(ctx, email); err != nil {
				t.Fatalf("RefreshQuota(%s): %v", email, err)
			}
		}
	}
	// 交替对话：把当前账号来回切换
	for _, email := range []string{"a@x", "b@x", "a@x", "b@x"} {
		if err := e.p.SetCurrent(ctx, email); err != nil {
			t.Fatal(err)
		}
		code, body := e.chat(t)
		if code != http.StatusOK || !strings.Contains(body, `"ok":true`) {
			t.Fatalf("对话 %s：%d %s", email, code, body)
		}
	}

	// 每个账号的令牌只出现在自己的代理隧道里
	for _, c := range []struct {
		email string
		own   *fakeProxy
		other *fakeProxy
	}{{"a@x", e.p1, e.p2}, {"b@x", e.p2, e.p1}} {
		encoded := strings.ReplaceAll(c.email, "@", "%40")
		eventually(t, c.email+" 的请求经过自己的代理", func() bool {
			return c.own.saw("refresh_token=rt-"+encoded) && c.own.saw("Bearer at-"+c.email+"-")
		})
		if c.other.saw("Bearer at-"+c.email+"-") || c.other.saw("rt-"+encoded) {
			t.Fatalf("%s 的请求串到了另一个账号的代理", c.email)
		}
	}
	if e.p1.connectCount() == 0 || e.p2.connectCount() == 0 {
		t.Fatalf("CONNECT 次数 p1=%d p2=%d", e.p1.connectCount(), e.p2.connectCount())
	}
	if n := e.direct.n.Load(); n != 0 {
		t.Fatalf("有 %d 次请求没有走账号代理", n)
	}
	if n := e.global.Load(); n != 0 {
		t.Fatalf("有 %d 次请求走了全局默认出口", n)
	}
	for _, h := range e.google.hitsOf("/v1internal:streamGenerateContent") {
		if email := emailFromAuth(h.auth); email != "a@x" && email != "b@x" {
			t.Fatalf("对话带了未知令牌：%q", h.auth)
		}
	}
	// 同一个代理连接池被复用：一个代理只建 1~2 条隧道（每个账号、每种客户端不会各建一条）
	if n := e.p1.connectCount(); n > 2 {
		t.Fatalf("p1 建了 %d 条隧道，连接池没有按代理复用", n)
	}
	if strings.Contains(e.logs.String(), pass1) || strings.Contains(e.logs.String(), pass2) {
		t.Fatalf("日志里出现了代理密码")
	}
}

// 代理断掉：请求换到别的号成功；断掉的号没有任何直连；启用开关不变；代理恢复后能重新被选中。
func TestProxyDownFailsOverWithoutDirectAndRecovers(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	for _, email := range []string{"a@x", "b@x"} {
		if err := e.p.Recheck(ctx, email); err != nil {
			t.Fatal(err)
		}
	}
	if err := e.p.SetCurrent(ctx, "a@x"); err != nil {
		t.Fatal(err)
	}
	if code, body := e.chat(t); code != http.StatusOK {
		t.Fatalf("初始对话失败：%d %s", code, body)
	}
	e.waitRequests(t, 1)
	before := len(e.google.hitsOf("/v1internal:streamGenerateContent"))

	// 断掉 a@x 的代理；转发是按空闲度轮转的，连发两次让 a@x 也被选到一次并失败换号
	e.p1.setDown(true)
	e.chat(t)
	e.waitRequests(t, 2)
	code, body := e.chat(t)
	if code != http.StatusOK || !strings.Contains(body, `"ok":true`) {
		t.Fatalf("代理断掉后没有换号成功：%d %s", code, body)
	}
	hits := e.google.hitsOf("/v1internal:streamGenerateContent")[before:]
	if len(hits) != 2 {
		t.Fatalf("断掉后上游收到 %d 次请求，期望只有换号后的 2 次成功", len(hits))
	}
	for _, h := range hits {
		if emailFromAuth(h.auth) != "b@x" {
			t.Fatalf("断掉的号请求还是到了上游：%+v", h)
		}
	}
	if n := e.direct.n.Load(); n != 0 {
		t.Fatalf("代理断掉后有 %d 次请求改走了直连", n)
	}
	if n := e.global.Load(); n != 0 {
		t.Fatalf("代理断掉后有 %d 次请求改走了全局默认出口", n)
	}

	// 看板状态：写「代理连不上」，状态仍是 active，启用开关没变
	v := e.accountView(t, "a@x")
	if v.ProxyError == "" || !strings.Contains(v.ProxyError, "代理") {
		t.Fatalf("a@x 的代理故障没写进状态：%+v", v)
	}
	if v.Status != model.StatusActive || !v.Enabled {
		t.Fatalf("代理故障不应改账号状态或启用开关：status=%s enabled=%v", v.Status, v.Enabled)
	}
	if v.Proxy != e.p1.label() || strings.Contains(v.Proxy, pass1) || strings.Contains(v.Proxy, "user1") {
		t.Fatalf("看板代理应为不含凭据的地址：%q", v.Proxy)
	}
	st, err := e.st.ListAccounts(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range st {
		if a.Email == "a@x" && (a.Status != model.StatusActive || !a.Enabled) {
			t.Fatalf("落盘的账号状态被代理故障改动了：%+v", a)
		}
	}
	// 事件写明「代理连不上」，和账号失效分开，且不含密码
	events, err := e.st.RecentEvents(ctx, 200)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, ev := range events {
		if ev.Kind == model.EventError && strings.Contains(ev.Detail, "a@x 代理连不上") && strings.Contains(ev.Detail, e.p1.label()) {
			found = true
		}
		if strings.Contains(ev.Detail, pass1) || strings.Contains(ev.Detail, "user1") {
			t.Fatalf("事件里出现了代理凭据：%q", ev.Detail)
		}
	}
	if !found {
		t.Fatalf("事件日志里没有「代理连不上」：%+v", events)
	}

	// 故障号不再被选中（当前账号仍是它也一样）
	if err := e.p.SetCurrent(ctx, "a@x"); err != nil {
		t.Fatal(err)
	}
	l, err := e.p.Pick(ctx, model.GroupGemini, nil)
	if err != nil || l.Email != "b@x" {
		t.Fatalf("代理连不上的号不应被选中：%+v %v", l, err)
	}
	// 强制刷新令牌也会被代理错误挡住，不判账号失效
	if _, err := e.p.Token(ctx, "a@x", true); err == nil || !upstream.IsProxyError(err) {
		t.Fatalf("代理断掉时刷新令牌应返回代理错误：%v", err)
	}
	if v := e.accountView(t, "a@x"); v.Status != model.StatusActive || !v.Enabled {
		t.Fatalf("刷新令牌时代理故障改了账号状态：%+v", v)
	}
	if strings.Contains(e.logs.String(), pass1) {
		t.Fatalf("日志里出现了代理密码")
	}

	// 代理恢复后，后台检查让它重新可用
	e.p1.setDown(false)
	if err := e.p.RefreshAll(ctx); err != nil {
		t.Fatal(err)
	}
	eventually(t, "a@x 代理恢复", func() bool {
		v := e.accountView(t, "a@x")
		return v.ProxyError == ""
	})
	if _, err := e.p.Pick(ctx, model.GroupGemini, []string{"b@x"}); err != nil {
		t.Fatalf("代理恢复后 a@x 应能重新被选中：%v", err)
	}
	events, _ = e.st.RecentEvents(ctx, 200)
	recovered := false
	for _, ev := range events {
		if strings.Contains(ev.Detail, "a@x 代理已恢复") {
			recovered = true
		}
	}
	if !recovered {
		t.Fatalf("代理恢复后没有记事件")
	}
	if v := e.accountView(t, "a@x"); v.Status != model.StatusActive || !v.Enabled {
		t.Fatalf("恢复后账号状态被动了：%+v", v)
	}
}

// 授权链接加号带代理（贴码路径）：换码走代理，账号里存下来；重新登录不带代理时保留。
// 同时覆盖接口返回、事件和日志里搜不到代理密码。
func TestLoginWithProxyStoresItAndReloginKeepsIt(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	logs := e.logs
	handler := web.New(web.Config{
		Ctl: e.p, OAuth: e.api, PublicURL: "https://pool.example.com", AllowedHosts: []string{"pool.example.com"},
		ProbeProxy: e.exits.Probe, Log: slog.New(slog.NewTextHandler(logs, nil)),
	})
	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)
	client := &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: 10 * time.Second}
	t.Cleanup(client.CloseIdleConnections)
	do := func(method, path, body string) (int, string) {
		t.Helper()
		req, _ := http.NewRequest(method, ts.URL+path, strings.NewReader(body))
		req.Host = "pool.example.com"
		if method == http.MethodPost {
			req.Header.Set("X-Agy-Rotate", "1")
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	var allBodies syncBuffer
	doLogin := func(body string) (string, string) {
		t.Helper()
		code, resp := do(http.MethodPost, "/api/login", body)
		allBodies.Write([]byte(resp))
		if code != http.StatusOK {
			t.Fatalf("POST /api/login：%d %s", code, resp)
		}
		var r struct {
			State  string `json:"state"`
			Manual bool   `json:"manual"`
		}
		if err := json.Unmarshal([]byte(resp), &r); err != nil || r.State == "" || !r.Manual {
			t.Fatalf("登录响应：%s %v", resp, err)
		}
		return r.State, resp
	}

	// 1. 带代理发起登录（格式不对的地址回 400）
	if code, resp := do(http.MethodPost, "/api/login", `{"proxyUrl":"socks5://127.0.0.1:1080"}`); code != http.StatusBadRequest {
		t.Fatalf("格式不对的代理应回 400：%d %s", code, resp)
	}
	if code, resp := do(http.MethodPost, "/api/login", `{"proxyUrl":"http://u:`+pass1+`@127.0.0.1:notaport"}`); code != http.StatusBadRequest || strings.Contains(resp, pass1) {
		t.Fatalf("格式不对的代理应回 400 且不带密码：%d %s", code, resp)
	}
	p1URL := e.p1.urlWithCreds("user1", pass1)
	state, loginResp := doLogin(`{"proxyUrl":"` + p1URL + `","note":"新号"}`)
	if strings.Contains(loginResp, pass1) || strings.Contains(loginResp, "user1") {
		t.Fatalf("登录响应带出了代理凭据：%s", loginResp)
	}

	// 2. 贴码完成：换令牌和入池检查都走 p1
	code, resp := do(http.MethodPost, "/api/login/"+state+"/code", `{"code":"code-a@x"}`)
	allBodies.Write([]byte(resp))
	if code != http.StatusOK || !strings.Contains(resp, `"done":true`) {
		t.Fatalf("贴码登录失败：%d %s", code, resp)
	}
	if strings.Contains(resp, pass1) || strings.Contains(resp, "user1") {
		t.Fatalf("贴码响应带出了代理凭据：%s", resp)
	}
	a, err := e.st.GetAccount(ctx, "a@x")
	if err != nil {
		t.Fatal(err)
	}
	if a.ProxyURL != p1URL {
		t.Fatalf("账号里存的代理 = %q，期望 %q", a.ProxyURL, p1URL)
	}
	if !e.p1.saw("grant_type=authorization_code") || !e.p1.saw("code=code-a%40x") {
		t.Fatalf("换授权码没有走 p1")
	}
	if !e.p1.saw("Bearer at-a@x-") {
		t.Fatalf("入池检查没有走 p1")
	}
	if e.p2.saw("code-a@x") || e.p2.saw("a@x") || e.direct.n.Load() != 0 {
		t.Fatalf("登录请求走错了出口：p2=%v direct=%d", e.p2.saw("a@x"), e.direct.n.Load())
	}

	// 3. 重新登录同一个号、不带代理：保留原来的代理
	presence := func() int { return e.p1.count("/v1internal:loadCodeAssist") }
	before := presence()
	state, _ = doLogin(`{"note":"重新登录"}`)
	code, resp = do(http.MethodPost, "/api/login/"+state+"/code", `{"code":"code-a@x"}`)
	allBodies.Write([]byte(resp))
	if code != http.StatusOK || !strings.Contains(resp, `"done":true`) {
		t.Fatalf("重新登录失败：%d %s", code, resp)
	}
	if a, _ := e.st.GetAccount(ctx, "a@x"); a.ProxyURL != p1URL {
		t.Fatalf("重新登录不带代理后原代理被清掉了：%q", a.ProxyURL)
	}
	if presence() == before {
		t.Fatalf("重新登录时没有沿用原代理出网")
	}

	// 4. /api/state 只给协议、主机、端口
	code, stateResp := do(http.MethodGet, "/api/state", "")
	allBodies.Write([]byte(stateResp))
	if code != http.StatusOK {
		t.Fatalf("GET /api/state：%d %s", code, stateResp)
	}
	var st struct {
		Accounts []struct {
			Email string `json:"email"`
			Proxy string `json:"proxy"`
		} `json:"accounts"`
	}
	if err := json.Unmarshal([]byte(stateResp), &st); err != nil {
		t.Fatal(err)
	}
	foundProxy := false
	for _, acc := range st.Accounts {
		if acc.Email == "a@x" {
			if acc.Proxy != e.p1.label() {
				t.Fatalf("/api/state 里的 proxy = %q，期望 %q", acc.Proxy, e.p1.label())
			}
			foundProxy = true
		}
	}
	if !foundProxy {
		t.Fatalf("/api/state 里没有 a@x：%s", stateResp)
	}

	// 5. 接口返回、事件、日志、数据库事件表里都搜不到代理密码
	events, err := e.st.RecentEvents(ctx, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for _, ev := range events {
		if strings.Contains(ev.Detail, pass1) || strings.Contains(ev.Detail, "user1") {
			t.Fatalf("事件里有代理凭据：%q", ev.Detail)
		}
	}
	for name, text := range map[string]string{"接口返回": allBodies.String(), "日志": logs.String()} {
		if strings.Contains(text, pass1) || strings.Contains(text, "user1") {
			t.Fatalf("%s里出现了代理凭据", name)
		}
	}
}

// 换代理接口：先经它连通 Google 再保存，连不上不保存；空串清掉；同出口不能给第二个账号。
func TestSetProxyAPIAndProbe(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	if err := e.p.Recheck(ctx, "a@x"); err != nil {
		t.Fatal(err)
	}
	if err := e.p.Recheck(ctx, "b@x"); err != nil {
		t.Fatal(err)
	}
	target := strings.TrimPrefix(e.google.srv.URL, "http://")
	p3 := newFakeProxy(t, target)
	handler := web.New(web.Config{Ctl: e.p, OAuth: e.api, PublicURL: "https://pool.example.com", AllowedHosts: []string{"pool.example.com"}, ProbeProxy: e.exits.Probe})
	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)
	client := &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: 10 * time.Second}
	t.Cleanup(client.CloseIdleConnections)
	do := func(method, path, body string) (int, string) {
		t.Helper()
		req, _ := http.NewRequest(method, ts.URL+path, strings.NewReader(body))
		req.Host = "pool.example.com"
		if method == http.MethodPost {
			req.Header.Set("X-Agy-Rotate", "1")
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	path := "/api/accounts/b@x/proxy"

	// 缺字段 400；格式不对 400
	if code, resp := do(http.MethodPost, path, `{}`); code != http.StatusBadRequest {
		t.Fatalf("缺 proxyUrl 应回 400：%d %s", code, resp)
	}
	if code, resp := do(http.MethodPost, path, `{"proxyUrl":"ftp://127.0.0.1:21"}`); code != http.StatusBadRequest {
		t.Fatalf("格式不对应回 400：%d %s", code, resp)
	}
	// 连不上：回错误、不保存、错误里没有密码
	p3URL := p3.urlWithCreds("user3", pass3)
	p3.setDown(true)
	code, resp := do(http.MethodPost, path, `{"proxyUrl":"`+p3URL+`"}`)
	if code != http.StatusBadRequest || !strings.Contains(resp, "代理连不上") {
		t.Fatalf("连不上的代理应回 400 并说明：%d %s", code, resp)
	}
	if strings.Contains(resp, pass3) || strings.Contains(resp, "user3") {
		t.Fatalf("错误信息带出了代理凭据：%s", resp)
	}
	if a, _ := e.st.GetAccount(ctx, "b@x"); a.ProxyURL != e.p2.urlWithCreds("user2", pass2) {
		t.Fatalf("探测失败不应保存代理：%q", a.ProxyURL)
	}
	if p3.connectCount() == 0 {
		t.Fatalf("保存前应真的去探测代理")
	}

	// 被 a@x 占用的同一出口：400
	if code, resp := do(http.MethodPost, path, `{"proxyUrl":"http://other:pw@`+strings.TrimPrefix(e.p1.label(), "http://")+`"}`); code != http.StatusBadRequest {
		t.Fatalf("同出口已被占用应回 400：%d %s", code, resp)
	}

	// 连得上：保存
	p3.setDown(false)
	beforeProbe := len(e.google.hitsOf("/probe"))
	code, resp = do(http.MethodPost, path, `{"proxyUrl":"`+p3URL+`"}`)
	if code != http.StatusOK {
		t.Fatalf("设置代理失败：%d %s", code, resp)
	}
	if len(e.google.hitsOf("/probe")) != beforeProbe+1 {
		t.Fatalf("保存前没有经代理探测 Google")
	}
	if a, _ := e.st.GetAccount(ctx, "b@x"); a.ProxyURL != p3URL {
		t.Fatalf("代理没有保存：%q", a.ProxyURL)
	}
	if resp != "" && (strings.Contains(resp, pass3) || strings.Contains(resp, "user3")) {
		t.Fatalf("响应带出了代理凭据：%s", resp)
	}

	// 空串清掉
	if code, resp := do(http.MethodPost, path, `{"proxyUrl":""}`); code != http.StatusOK {
		t.Fatalf("清代理失败：%d %s", code, resp)
	}
	if a, _ := e.st.GetAccount(ctx, "b@x"); a.ProxyURL != "" {
		t.Fatalf("代理没有清掉：%q", a.ProxyURL)
	}
	events, _ := e.st.RecentEvents(ctx, 1000)
	for _, ev := range events {
		if strings.Contains(ev.Detail, pass3) || strings.Contains(ev.Detail, "user3") {
			t.Fatalf("事件里有代理凭据：%q", ev.Detail)
		}
	}
	if strings.Contains(e.logs.String(), pass3) {
		t.Fatalf("日志里有代理密码")
	}
}

// 每个代理一个连接池：交替请求不串、同代理复用连接；改掉/删掉账号后旧连接被关掉。
func TestResolverSeparatesConnectionPools(t *testing.T) {
	g := newFakeGoogle(t)
	target := strings.TrimPrefix(g.srv.URL, "http://")
	pa, pb := newFakeProxy(t, target), newFakeProxy(t, target)
	r := egress.New(nil)
	r.ProbeURL = "http://" + googleHost + "/probe"
	aURL, bURL := pa.urlWithCreds("ua", pass1), pb.urlWithCreds("ub", pass2)
	ca, err := r.GoogleClient(aURL)
	if err != nil {
		t.Fatal(err)
	}
	cb, err := r.GoogleClient(bURL)
	if err != nil {
		t.Fatal(err)
	}
	get := func(c *http.Client) {
		t.Helper()
		resp, err := c.Get("http://" + googleHost + "/probe")
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}
	for range 3 {
		get(ca)
		get(cb)
	}
	if pa.connectCount() != 1 || pb.connectCount() != 1 {
		t.Fatalf("同一代理的连接应复用：pa=%d pb=%d", pa.connectCount(), pb.connectCount())
	}
	// 关掉 a 的出口后，旧连接不再复用
	r.CloseIdle(aURL)
	get(ca)
	if pa.connectCount() != 2 || pb.connectCount() != 1 {
		t.Fatalf("CloseIdle 后应重建连接：pa=%d pb=%d", pa.connectCount(), pb.connectCount())
	}

	// 探测：通、断、格式不对
	if err := r.Probe(context.Background(), bURL); err != nil {
		t.Fatalf("代理探测应通过：%v", err)
	}
	pb.setDown(true)
	err = r.Probe(context.Background(), bURL)
	if !upstream.IsProxyError(err) || strings.Contains(err.Error(), pass2) || strings.Contains(err.Error(), "ub") {
		t.Fatalf("代理不通应返回不含凭据的代理错误：%v", err)
	}
	if _, err := r.GoogleClient("socks5://h:1"); !upstream.IsProxyError(err) {
		t.Fatalf("格式不对应返回代理错误：%v", err)
	}
}

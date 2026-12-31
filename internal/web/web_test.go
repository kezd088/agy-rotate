package web

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/auth"
	"github.com/riba2534/agy-rotate/internal/model"
)

const (
	testPublicURL = "http://127.0.0.1:18120"
	testHost      = "127.0.0.1:18120"
)

// fakeCtl 记录每次调用，返回预设的结果。
type fakeCtl struct {
	mu        sync.Mutex
	calls     []string
	err       error // 除 AddAccount 外所有方法返回的错误
	state     model.State
	threshold float64
	imported  []model.ImportItem

	addErr      error
	addView     model.AccountView
	addedTok    model.OAuthToken
	addNote     string
	addProxy    string
	addCtxProxy string

	setProxyErr error
	setProxies  []string
}

func (f *fakeCtl) record(call string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call)
	return f.err
}

func (f *fakeCtl) Calls() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}

func (f *fakeCtl) State(ctx context.Context) (model.State, error) {
	return f.state, f.record("State")
}
func (f *fakeCtl) RefreshQuota(ctx context.Context, email string) error {
	return f.record("RefreshQuota " + email)
}
func (f *fakeCtl) RefreshAll(ctx context.Context) error { return f.record("RefreshAll") }
func (f *fakeCtl) Recheck(ctx context.Context, email string) error {
	return f.record("Recheck " + email)
}
func (f *fakeCtl) SetCurrent(ctx context.Context, email string) error {
	return f.record("SetCurrent " + email)
}
func (f *fakeCtl) SetEnabled(ctx context.Context, email string, enabled bool) error {
	return f.record(fmt.Sprintf("SetEnabled %s %v", email, enabled))
}
func (f *fakeCtl) RemoveAccount(ctx context.Context, email string) error {
	return f.record("RemoveAccount " + email)
}
func (f *fakeCtl) AddAccount(ctx context.Context, tok model.OAuthToken, note, proxyURL string) (model.AccountView, error) {
	f.record("AddAccount " + tok.Email)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.addedTok, f.addNote, f.addProxy, f.addCtxProxy = tok, note, proxyURL, model.ExitProxy(ctx)
	return f.addView, f.addErr
}
func (f *fakeCtl) SetProxy(ctx context.Context, email, proxyURL string) error {
	f.mu.Lock()
	f.setProxies = append(f.setProxies, email+"="+proxyURL)
	f.mu.Unlock()
	f.record("SetProxy " + email)
	if f.setProxyErr != nil {
		return f.setProxyErr
	}
	return f.err
}
func (f *fakeCtl) SetLimits(ctx context.Context, email string, limits model.AccountLimits) error {
	return f.record(fmt.Sprintf("SetLimits %s %d %d %d %g %t", email, limits.Priority, limits.MaxConcurrency, limits.Weight, limits.LoadFactor, limits.RoutingOff))
}
func (f *fakeCtl) Import(ctx context.Context, items []model.ImportItem) (model.ImportResult, error) {
	f.mu.Lock()
	f.imported = items
	f.mu.Unlock()
	return model.ImportResult{Added: len(items)}, f.record(fmt.Sprintf("Import %d", len(items)))
}
func (f *fakeCtl) SetThreshold(ctx context.Context, v float64) error {
	f.mu.Lock()
	f.threshold = v
	f.mu.Unlock()
	return f.record("SetThreshold")
}

// fakeOAuth 记录授权链接参数和换码参数。
type fakeOAuth struct {
	mu            sync.Mutex
	authArgs      []string // state, verifier, redirectURI, loginHint
	exchanges     int
	exchangeArg   []string // code, verifier, redirectURI
	exchangeProxy string   // 换码时 ctx 上的账号代理
	tok           model.OAuthToken
	err           error
}

func (f *fakeOAuth) AuthCodeURL(state, verifier, redirectURI, loginHint string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.authArgs = []string{state, verifier, redirectURI, loginHint}
	return "https://accounts.example.test/auth?state=" + url.QueryEscape(state)
}

func (f *fakeOAuth) Exchange(ctx context.Context, code, verifier, redirectURI string) (model.OAuthToken, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.exchanges++
	f.exchangeArg = []string{code, verifier, redirectURI}
	f.exchangeProxy = model.ExitProxy(ctx)
	return f.tok, f.err
}

type testEnv struct {
	srv   *server
	h     http.Handler
	ctl   *fakeCtl
	oauth *fakeOAuth
}

func newEnv(t *testing.T, mod func(*Config)) *testEnv {
	t.Helper()
	ctl := &fakeCtl{}
	oauth := &fakeOAuth{tok: model.OAuthToken{AccessToken: "at", RefreshToken: "rt", Email: "new@example.com"}}
	ctl.addView = model.AccountView{Email: "new@example.com", Status: model.StatusActive, Enabled: true}
	cfg := Config{Ctl: ctl, OAuth: oauth, PublicURL: testPublicURL, CAPEM: []byte("-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n"), ProxyAddr: "127.0.0.1:18121"}
	if mod != nil {
		mod(&cfg)
	}
	s := newServer(cfg)
	return &testEnv{srv: s, h: s.routes(), ctl: ctl, oauth: oauth}
}

// do 发一个请求；mutating 为 true 时带上 X-Agy-Rotate: 1。
func (e *testEnv) do(method, target, body string, mutating bool) *httptest.ResponseRecorder {
	var r io.Reader
	if body != "" {
		r = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, target, r)
	req.Host = testHost
	if mutating {
		req.Header.Set("X-Agy-Rotate", "1")
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func decode[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
		t.Fatalf("响应不是 JSON：%v\n%s", err, rec.Body.String())
	}
	return v
}

// mutatingRoutes 是全部改状态的接口，以及合法的请求体和期望的 Controller 调用。
var mutatingRoutes = []struct {
	method, path, body, call string
}{
	{"POST", "/api/accounts/a@example.com/refresh", "", "RefreshQuota a@example.com"},
	{"POST", "/api/accounts/a@example.com/recheck", "", "Recheck a@example.com"},
	{"POST", "/api/accounts/a@example.com/current", "", "SetCurrent a@example.com"},
	{"POST", "/api/accounts/a@example.com/enabled", `{"enabled":true}`, "SetEnabled a@example.com true"},
	{"POST", "/api/accounts/a@example.com/enabled", `{"enabled":false}`, "SetEnabled a@example.com false"},
	{"DELETE", "/api/accounts/a@example.com", "", "RemoveAccount a@example.com"},
	{"POST", "/api/refresh-all", "", "RefreshAll"},
	{"POST", "/api/settings", `{"threshold":0.15}`, "SetThreshold"},
	{"POST", "/api/import", `[{"email":"b@example.com","refreshToken":"1//x"},{"email":"c@example.com","refreshToken":"1//y"}]`, "Import 2"},
}

func TestMutatingRoutesCallController(t *testing.T) {
	for _, rt := range mutatingRoutes {
		t.Run(rt.call, func(t *testing.T) {
			e := newEnv(t, nil)
			rec := e.do(rt.method, rt.path, rt.body, true)
			if rec.Code != http.StatusOK {
				t.Fatalf("状态码 %d：%s", rec.Code, rec.Body.String())
			}
			if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
				t.Fatalf("Content-Type = %q", ct)
			}
			if got := e.ctl.Calls(); !reflect.DeepEqual(got, []string{rt.call}) {
				t.Fatalf("Controller 调用 = %v，期望 [%s]", got, rt.call)
			}
			switch rt.call {
			case "Import 2":
				res := decode[model.ImportResult](t, rec)
				if res.Added != 2 || e.ctl.imported[1].RefreshToken != "1//y" {
					t.Fatalf("导入结果 %+v，收到 %+v", res, e.ctl.imported)
				}
			case "SetThreshold":
				if e.ctl.threshold != 0.15 {
					t.Fatalf("threshold = %v", e.ctl.threshold)
				}
				fallthrough
			default:
				if got := decode[map[string]bool](t, rec); !got["ok"] {
					t.Fatalf("响应 %s", rec.Body.String())
				}
			}
		})
	}
}

func TestPathEmailIsUnescaped(t *testing.T) {
	e := newEnv(t, nil)
	rec := e.do("POST", "/api/accounts/"+url.PathEscape("a+tag@example.com")+"/refresh", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 %d", rec.Code)
	}
	if got := e.ctl.Calls(); got[0] != "RefreshQuota a+tag@example.com" {
		t.Fatalf("调用 %v", got)
	}
}

func TestState(t *testing.T) {
	e := newEnv(t, nil)
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	e.ctl.state = model.State{
		Now:       now,
		Threshold: 0.1,
		Current:   map[model.Group]string{model.GroupGemini: "a@example.com", model.Group3P: "a@example.com"},
		Accounts: []model.AccountView{{
			Email: "a@example.com", Note: "P1", Status: model.StatusActive, Enabled: true,
			Quota: &model.Quota{FetchedAt: now, Groups: []model.GroupQuota{{Group: model.GroupGemini, DisplayName: "Gemini Models",
				Buckets: []model.Bucket{{BucketID: "gemini-5h", Window: "5h", Remaining: 0.5, ResetTime: now.Add(time.Hour)}}}}},
			CurrentFor:  []model.Group{model.GroupGemini, model.Group3P},
			Requests24h: model.RequestCount{Total: 12, Errors: 1},
		}},
		Events: []model.Event{{ID: 1, Time: now, Kind: model.EventSwitch, Group: model.GroupGemini, Detail: "换号"}},
	}
	rec := e.do("GET", "/api/state", "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 %d：%s", rec.Code, rec.Body.String())
	}
	if got := decode[model.State](t, rec); !reflect.DeepEqual(got, e.ctl.state) {
		t.Fatalf("State 往返不一致：\n%+v\n%+v", got, e.ctl.state)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q", cc)
	}
}

func TestHealthz(t *testing.T) {
	e := newEnv(t, nil)
	rec := e.do("GET", "/healthz", "", false)
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"ok":true}` {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
}

func TestAdminAuthProtectsDashboard(t *testing.T) {
	hash, err := auth.HashPassword("admin-password")
	if err != nil {
		t.Fatal(err)
	}
	am, err := auth.New(hash)
	if err != nil {
		t.Fatal(err)
	}
	e := newEnv(t, func(c *Config) { c.AdminAuth = am })
	if rec := e.do("GET", "/api/state", "", false); rec.Code != http.StatusUnauthorized {
		t.Fatalf("未登录状态码 %d", rec.Code)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(`{"password":"admin-password"}`))
	req.Host = testHost
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("登录状态码 %d：%s", rec.Code, rec.Body.String())
	}
	cookies := rec.Result().Cookies()
	if len(cookies) != 2 {
		t.Fatalf("登录 cookie 数量 %d", len(cookies))
	}
	req = httptest.NewRequest(http.MethodGet, "/api/state", nil)
	req.Host = testHost
	for _, c := range cookies {
		req.AddCookie(c)
	}
	rec = httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("登录后状态码 %d：%s", rec.Code, rec.Body.String())
	}
}

func TestHostWhitelist(t *testing.T) {
	e := newEnv(t, nil)
	cases := map[string]int{
		"127.0.0.1:18120":    http.StatusOK,
		"localhost:18120":    http.StatusOK,
		"LOCALHOST:18120":    http.StatusOK,
		"evil.example:18120": http.StatusForbidden,
		"127.0.0.1:18121":    http.StatusForbidden,
		"127.0.0.1":          http.StatusForbidden,
		"":                   http.StatusForbidden,
	}
	for host, want := range cases {
		req := httptest.NewRequest("GET", "/healthz", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("Host %q：状态码 %d，期望 %d", host, rec.Code, want)
		}
		if rec.Header().Get("X-Frame-Options") != "DENY" {
			t.Errorf("Host %q：缺少安全响应头", host)
		}
	}
	// 被拒的 Host 不能调到 Controller。
	req := httptest.NewRequest("POST", "/api/refresh-all", nil)
	req.Host = "evil.example:18120"
	req.Header.Set("X-Agy-Rotate", "1")
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || len(e.ctl.Calls()) != 0 {
		t.Fatalf("状态码 %d，调用 %v", rec.Code, e.ctl.Calls())
	}
}

func TestAllowedHostsOverride(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.AllowedHosts = []string{"dash.internal:8080"} })
	for host, want := range map[string]int{"dash.internal:8080": 200, "127.0.0.1:18120": 403} {
		req := httptest.NewRequest("GET", "/healthz", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("Host %q：状态码 %d，期望 %d", host, rec.Code, want)
		}
	}
}

func TestDefaultHosts(t *testing.T) {
	cases := map[string][]string{
		"http://127.0.0.1:18120": {"127.0.0.1:18120", "localhost:18120", "127.0.0.1:18120"},
		"http://box.lan:9000/":   {"box.lan:9000", "localhost:9000", "127.0.0.1:9000"},
		"http://[::1]:18120":     {"[::1]:18120", "localhost:18120", "127.0.0.1:18120"},
		"http://localhost":       {"localhost", "localhost", "127.0.0.1"},
		"":                       nil,
		"not a url with no host": nil,
	}
	for in, want := range cases {
		if got := defaultHosts(in); !reflect.DeepEqual(got, want) {
			t.Errorf("defaultHosts(%q) = %v，期望 %v", in, got, want)
		}
	}
}

func TestMutationsRequireHeaderAndMethod(t *testing.T) {
	e := newEnv(t, nil)
	for _, rt := range append(mutatingRoutes, struct{ method, path, body, call string }{"POST", "/api/login", `{}`, ""}) {
		if rec := e.do(rt.method, rt.path, rt.body, false); rec.Code != http.StatusForbidden {
			t.Errorf("%s %s 不带 X-Agy-Rotate：状态码 %d，期望 403", rt.method, rt.path, rec.Code)
		}
		// 头的值必须是 1。
		req := httptest.NewRequest(rt.method, rt.path, strings.NewReader(rt.body))
		req.Host = testHost
		req.Header.Set("X-Agy-Rotate", "true")
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s %s X-Agy-Rotate=true：状态码 %d，期望 403", rt.method, rt.path, rec.Code)
		}
		if rec := e.do("GET", rt.path, "", true); rec.Code != http.StatusMethodNotAllowed {
			t.Errorf("GET %s：状态码 %d，期望 405", rt.path, rec.Code)
		}
	}
	if calls := e.ctl.Calls(); len(calls) != 0 {
		t.Fatalf("被拒的请求调到了 Controller：%v", calls)
	}
	if e.oauth.authArgs != nil {
		t.Fatal("被拒的 /api/login 生成了授权链接")
	}
}

func TestControllerErrors(t *testing.T) {
	cases := []struct {
		err  error
		code int
		warn bool // 是否记告警日志
	}{
		{fmt.Errorf("pool: %w", model.ErrNotFound), http.StatusNotFound, false},
		{fmt.Errorf("%w: 账号邮箱为空", model.ErrInvalid), http.StatusBadRequest, false},
		{fmt.Errorf("%w，这个号的订阅是「Google AI Pro · Trial」", model.ErrNotPaid), http.StatusBadRequest, false},
		{&model.APIError{Op: "retrieveUserQuotaSummary", Status: 500, Message: "boom"}, http.StatusBadGateway, true},
		{errors.New("磁盘满了"), http.StatusInternalServerError, true},
	}
	for _, c := range cases {
		var logs bytes.Buffer
		e := newEnv(t, func(cfg *Config) { cfg.Log = slog.New(slog.NewTextHandler(&logs, nil)) })
		e.ctl.err = c.err
		for _, rt := range mutatingRoutes {
			rec := e.do(rt.method, rt.path, rt.body, true)
			if rec.Code != c.code {
				t.Errorf("%v：%s %s 状态码 %d，期望 %d", c.err, rt.method, rt.path, rec.Code, c.code)
				continue
			}
			if got := decode[map[string]string](t, rec); got["error"] != c.err.Error() {
				t.Errorf("错误体 %v", got)
			}
		}
		if rec := e.do("GET", "/api/state", "", false); rec.Code != c.code {
			t.Errorf("%v：/api/state 状态码 %d", c.err, rec.Code)
		}
		if warned := strings.Contains(logs.String(), "level=WARN"); warned != c.warn {
			t.Errorf("%v：告警日志 = %v，期望 %v\n%s", c.err, warned, c.warn, logs.String())
		}
	}
}

// TestImportInvalidIsBadRequest 是回归测试：Controller 用 ErrInvalid 报参数错误时回 400 和中文说明，而不是 500。
func TestImportInvalidIsBadRequest(t *testing.T) {
	e := newEnv(t, nil)
	e.ctl.err = fmt.Errorf("%w: 账号邮箱为空", model.ErrInvalid)
	rec := e.do("POST", "/api/import", `[{"email":"","refreshToken":"x"}]`, true)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("状态码 %d，期望 400：%s", rec.Code, rec.Body.String())
	}
	if got := decode[map[string]string](t, rec)["error"]; !strings.Contains(got, "账号邮箱为空") {
		t.Fatalf("错误说明 %q", got)
	}
}

// TestUpstreamBodyNotExposed 检查上游原始响应体只进日志，不出现在返回给浏览器的错误里。
func TestUpstreamBodyNotExposed(t *testing.T) {
	const rawBody = "<html>upstream-raw-body</html>"
	upstream := &model.APIError{Op: "loadCodeAssist", Status: 500, Reason: "INTERNAL", Body: rawBody}

	var logs bytes.Buffer
	e := newEnv(t, func(cfg *Config) { cfg.Log = slog.New(slog.NewTextHandler(&logs, nil)) })
	e.ctl.err = fmt.Errorf("检查 a@example.com 失败：%w", upstream)
	rec := e.do("POST", "/api/accounts/a@example.com/recheck", "", true)
	got := decode[map[string]string](t, rec)["error"]
	if rec.Code != http.StatusBadGateway || strings.Contains(got, "upstream-raw-body") {
		t.Fatalf("%d %q", rec.Code, got)
	}
	if want := "检查 a@example.com 失败：loadCodeAssist: HTTP 500 INTERNAL"; got != want {
		t.Fatalf("错误说明 %q，期望 %q", got, want)
	}
	if !strings.Contains(logs.String(), "upstream-raw-body") {
		t.Fatalf("日志里没有完整错误：%s", logs.String())
	}

	// 添加账号时换码失败：回调页和轮询结果都不能带原始响应体。
	e = newEnv(t, nil)
	e.oauth.err = &model.APIError{Op: "token", Status: 400, Reason: "invalid_request", Body: rawBody}
	state, _ := e.startLogin(t, `{}`)
	page := e.callback("state=" + url.QueryEscape(state) + "&code=x").Body.String()
	_, st := e.loginStatus(t, state)
	if strings.Contains(page, "upstream-raw-body") || strings.Contains(st.Error, "upstream-raw-body") || !strings.Contains(st.Error, "HTTP 400 invalid_request") {
		t.Fatalf("回调页或轮询结果带了原始响应体：%q\n%s", st.Error, page)
	}
}

func TestBodyValidation(t *testing.T) {
	big := `{"threshold":0.1,"pad":"` + strings.Repeat("x", maxBody) + `"}`
	bigImport := `[{"email":"a@example.com","refreshToken":"` + strings.Repeat("x", maxImportBody) + `"}]`
	okImport := `[{"email":"a@example.com","refreshToken":"` + strings.Repeat("x", 2<<20) + `"}]`
	cases := []struct {
		path, body string
		code       int
	}{
		{"/api/accounts/a@example.com/enabled", `{}`, 400},
		{"/api/accounts/a@example.com/enabled", `{"enabled":"yes"}`, 400},
		{"/api/accounts/a@example.com/enabled", ``, 400},
		{"/api/settings", `{}`, 400},
		{"/api/settings", `{"threshold":-0.1}`, 400},
		{"/api/settings", `{"threshold":0.95}`, 400},
		{"/api/settings", `not json`, 400},
		{"/api/settings", big, 413},
		{"/api/import", `[]`, 400},
		{"/api/import", `{"email":"a"}`, 400},
		{"/api/import", bigImport, 413},
		{"/api/import", okImport, 200}, // 2MB 超过普通上限，但在导入上限内
		{"/api/login", big, 413},
	}
	for _, c := range cases {
		e := newEnv(t, nil)
		rec := e.do("POST", c.path, c.body, true)
		if rec.Code != c.code {
			t.Errorf("%s %.40q：状态码 %d，期望 %d（%s）", c.path, c.body, rec.Code, c.code, rec.Body.String())
		}
		if c.code != 200 && len(e.ctl.Calls()) != 0 {
			t.Errorf("%s：非法请求调到了 Controller", c.path)
		}
	}
}

func TestIndexAndStatic(t *testing.T) {
	e := newEnv(t, nil)
	rec := e.do("GET", "/", "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 %d", rec.Code)
	}
	h := rec.Header()
	if ct := h.Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("Content-Type = %q", ct)
	}
	if c := h.Get("Content-Security-Policy"); !strings.Contains(c, "default-src 'none'") || !strings.Contains(c, "script-src 'self'") {
		t.Fatalf("CSP = %q", c)
	}
	if h.Get("X-Content-Type-Options") != "nosniff" || h.Get("X-Frame-Options") != "DENY" {
		t.Fatalf("缺少安全响应头：%v", h)
	}
	body := rec.Body.String()
	if !strings.Contains(body, `data-proxy-addr="127.0.0.1:18121"`) {
		t.Error("首页没有带上本机代理地址")
	}
	if strings.Contains(body, "<script>") || strings.Contains(body, "<style") || strings.Contains(body, "style=") {
		t.Error("首页有内联脚本或样式，会被 CSP 拦截")
	}

	// 三个页面引用的文件都要嵌进程序、类型正确；带哈希的长期缓存，其余每次都问一遍。
	types := map[string]string{".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2"}
	refs := map[string]bool{}
	for _, page := range []string{"index.html", "login.html", "result.html"} {
		b, err := staticFS.ReadFile("static/" + page)
		if err != nil {
			t.Fatal(err)
		}
		found := regexp.MustCompile(`(?:src|href)="(/static/[^"]+)"`).FindAllStringSubmatch(string(b), -1)
		if len(found) == 0 {
			t.Errorf("%s 没有引用任何静态文件", page)
		}
		for _, m := range found {
			refs[m[1]] = true
		}
	}
	assets, err := staticFS.ReadDir("static/assets")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range assets {
		refs["/static/assets/"+f.Name()] = true
	}
	for ref := range refs {
		rec := e.do("GET", ref, "", false)
		// 图标地址带 ?v= 防旧缓存
		file, _, _ := strings.Cut(ref, "?")
		want := types[path.Ext(file)]
		if rec.Code != http.StatusOK || want == "" || !strings.HasPrefix(rec.Header().Get("Content-Type"), want) {
			t.Errorf("%s：%d %q", ref, rec.Code, rec.Header().Get("Content-Type"))
		}
		cache := "no-cache"
		if strings.HasPrefix(ref, "/static/assets/") {
			cache = "public, max-age=31536000, immutable"
		}
		if got := rec.Header().Get("Cache-Control"); got != cache {
			t.Errorf("%s：Cache-Control = %q，期望 %q", ref, got, cache)
		}
	}
	for _, path := range []string{"/static/index.html", "/static/result.html", "/static/login.html", "/static/missing.js", "/static/assets/missing.js", "/static/assets/", "/static/assets", "/nope", "/api/nope"} {
		if rec := e.do("GET", path, "", false); rec.Code != http.StatusNotFound {
			t.Errorf("%s：状态码 %d，期望 404", path, rec.Code)
		}
	}
}

func TestCAPEM(t *testing.T) {
	e := newEnv(t, nil)
	rec := e.do("GET", "/ca.pem", "", false)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/x-pem-file" {
		t.Fatalf("%d %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	if rec.Body.String() != string(e.srv.cfg.CAPEM) {
		t.Fatalf("证书内容不一致")
	}
	e = newEnv(t, func(c *Config) { c.CAPEM = nil })
	if rec := e.do("GET", "/ca.pem", "", false); rec.Code != http.StatusNotFound {
		t.Fatalf("没有 CA 时状态码 %d", rec.Code)
	}
}

// uiSource 读前端源码（ui/src），键是相对路径。界面由打包产物提供，产物压缩过，规矩在源码上查。
func uiSource(t *testing.T) map[string]string {
	t.Helper()
	files := map[string]string{}
	root := os.DirFS("ui/src")
	err := fs.WalkDir(root, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || (path.Ext(name) != ".ts" && path.Ext(name) != ".tsx") {
			return err
		}
		b, err := fs.ReadFile(root, name)
		files[name] = string(b)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func wantSource(t *testing.T, files map[string]string, name string, wants ...string) {
	t.Helper()
	for _, want := range wants {
		if !strings.Contains(files[name], want) {
			t.Errorf("ui/src/%s 缺少 %q", name, want)
		}
	}
}

// TestUISendsCSRFHeader 检查前端只通过 api() 调接口，api() 总是带 X-Agy-Rotate，改状态时带 CSRF token；
// 同时确认业务代码没有拼接 HTML。
func TestUISendsCSRFHeader(t *testing.T) {
	files := uiSource(t)
	wantSource(t, files, "api.ts",
		`const headers: Record<string, string> = { "X-Agy-Rotate": "1" }`,
		`if (method !== "GET") headers["X-Agy-CSRF"] = csrfToken()`)
	for name, src := range files {
		// api.ts 是唯一的接口出口；fonts.ts 只取自带的字体文件。
		want := 0
		if name == "api.ts" || name == "fonts.ts" {
			want = 1
		}
		if n := strings.Count(src, "fetch("); n != want {
			t.Errorf("ui/src/%s 有 %d 处 fetch(，期望 %d", name, n, want)
		}
		for _, bad := range []string{"XMLHttpRequest", "sendBeacon", "innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval("} {
			if strings.Contains(src, bad) {
				t.Errorf("ui/src/%s 不应使用 %s", name, bad)
			}
		}
		// chart.tsx 是 shadcn 原件，只拿它拼图表颜色。
		if name != "components/ui/chart.tsx" && strings.Contains(src, "dangerouslySetInnerHTML") {
			t.Errorf("ui/src/%s 不应使用 dangerouslySetInnerHTML", name)
		}
	}
	for _, page := range []string{"index.html", "login.html", "result.html"} {
		html, _ := staticFS.ReadFile("static/" + page)
		if regexp.MustCompile(`\son[a-z]+=`).Match(html) {
			t.Errorf("%s 有内联事件处理器", page)
		}
	}
}

// TestExpiredQuotaCountsAsFull 检查过了重置时间的额度按满的算，且条和数字用同一个值。
func TestExpiredQuotaCountsAsFull(t *testing.T) {
	files := uiSource(t)
	wantSource(t, files, "pool.ts", "if (reset !== null && reset <= now) return 1")
	wantSource(t, files, "quota.tsx", `"--value": Math.ceil(left * 100)`, "{pct(left)}")
}

// TestUIStyleAllowedByCSP 检查没有用字符串设置 style：
// CSP 的 style-src 'self' 会拦截 setAttribute('style', ...)，进度条会一直满格。
func TestUIStyleAllowedByCSP(t *testing.T) {
	for name, src := range uiSource(t) {
		if regexp.MustCompile(`setAttribute\(\s*["']style["']`).MatchString(src) {
			t.Errorf("ui/src/%s 用字符串设置 style，会被 CSP 拦截", name)
		}
	}
}

// TestEmailShownOnce 检查账号和事件的邮箱只出现一处：账号池没有单独的邮箱列，事件只在句子里没写邮箱时补上。
func TestEmailShownOnce(t *testing.T) {
	files := uiSource(t)
	for _, name := range []string{"accounts/columns.tsx", "pages/events.tsx"} {
		if strings.Contains(files[name], `id: "email"`) {
			t.Errorf("ui/src/%s 又有了单独的邮箱列", name)
		}
	}
	wantSource(t, files, "pages/events.tsx", "e.email && !e.detail.includes(e.email)")
	if strings.Contains(files["pages/overview.tsx"], "event.email") {
		t.Error("总览的最近事件又单独写了一遍邮箱")
	}
}

// TestBulkWhere 检查账号池和 Key 能勾选几行一起操作，机器、事件是逐个来。
func TestBulkWhere(t *testing.T) {
	files := uiSource(t)
	wantSource(t, files, "accounts/page.tsx", "bulk={")
	// 服务器配置里的 Key 只能移分组
	wantSource(t, files, "pages/keys.tsx", "bulk={", "here.filter((k) => k.managed)")
	for _, name := range []string{"pages/machines.tsx", "pages/events.tsx"} {
		if files[name] == "" || strings.Contains(files[name], "bulk={") {
			t.Errorf("ui/src/%s 不应有批量操作", name)
		}
	}
}

// TestFixedKeysNotRemovableInUI 检查 Key 的停用和删除只给网页新建的，配置里的没有这两个键。
func TestFixedKeysNotRemovableInUI(t *testing.T) {
	files := uiSource(t)
	if n := strings.Count(files["pages/keys.tsx"], "k.managed"); n < 4 {
		t.Errorf("停用、删除没有都按 managed 判断：%d 处", n)
	}
	wantSource(t, files, "accounts/add.tsx", "kept && Date.now() < kept.until ? kept : null")
}

func TestIndexAuthEnabledFlag(t *testing.T) {
	local := newEnv(t, nil)
	page := local.do("GET", "/", "", false).Body.String()
	if !strings.Contains(page, `<body data-auth-enabled="false"`) {
		t.Errorf("本机模式首页缺少 data-auth-enabled=false")
	}

	hash, err := auth.HashPassword("admin-password")
	if err != nil {
		t.Fatal(err)
	}
	am, err := auth.New(hash)
	if err != nil {
		t.Fatal(err)
	}
	authed := newEnv(t, func(c *Config) { c.AdminAuth = am })
	loginReq := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(`{"password":"admin-password"}`))
	loginReq.Host = testHost
	loginRec := httptest.NewRecorder()
	authed.h.ServeHTTP(loginRec, loginReq)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("登录失败：%d %s", loginRec.Code, loginRec.Body.String())
	}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Host = testHost
	for _, c := range loginRec.Result().Cookies() {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	authed.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("认证模式首页状态码 %d", rec.Code)
	}
	authedPage := rec.Body.String()
	if !strings.Contains(authedPage, `<body data-auth-enabled="true"`) {
		t.Errorf("认证模式首页缺少 data-auth-enabled=true")
	}

	files := uiSource(t)
	wantSource(t, files, "api.ts", `export const AUTH = authEnabled !== "false"`)
	wantSource(t, files, "store.ts", "if (!AUTH) return")
	wantSource(t, files, "shell.tsx", "AUTH")
}

// TestMachineTelemetryUIAndOverviewRefresh 检查机器列表与 model.Machine JSON 字段名一致，
// 且概览页/机器页在定时轮询、切回标签页与视图切换时会按认证开关刷新机器和会话指标。
func TestMachineTelemetryUIAndOverviewRefresh(t *testing.T) {
	raw, err := json.Marshal(model.Machine{
		ID:            "m1",
		Name:          "studio",
		Enabled:       true,
		LastSeenAt:    time.Date(2026, 12, 25, 3, 0, 0, 0, time.UTC),
		LastIP:        "203.0.113.7",
		ClientVersion: "v1.2.3",
	})
	if err != nil {
		t.Fatal(err)
	}
	var encoded map[string]any
	if err := json.Unmarshal(raw, &encoded); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"lastSeenAt", "clientVersion", "lastIp"} {
		if _, ok := encoded[key]; !ok {
			t.Fatalf("model.Machine JSON 缺少字段 %q：%s", key, string(raw))
		}
	}

	files := uiSource(t)
	wantSource(t, files, "api.ts", "lastSeenAt?: string", "clientVersion?: string", "lastIp?: string")
	wantSource(t, files, "pages/machines.tsx", ".lastSeenAt", ".clientVersion", ".lastIp")
	wantSource(t, files, "store.ts",
		"if (mine !== turn) return",
		`["overview", "machines"].includes(pageNow())`,
		"if (wantsMachines()) loadMachines()",
		"setInterval(refresh, POLL)",
		`document.addEventListener("visibilitychange", refresh)`)
}

// TestDocsPage 检查接口文档写的是对外地址，不是打开看板时地址栏里的那个；支持哪些字段和后端一致。
func TestDocsPage(t *testing.T) {
	e := newEnv(t, func(c *Config) {
		c.PublicURL, c.AllowedHosts, c.Models = "https://pool.example.com/", []string{testHost}, []string{"m-a", "m-b"}
	})
	page := e.do("GET", "/", "", false).Body.String()
	for _, want := range []string{`data-public-url="https://pool.example.com"`, `data-models="m-a,m-b"`} {
		if !strings.Contains(page, want) {
			t.Errorf("首页缺少 %s", want)
		}
	}
	files := uiSource(t)
	for name, src := range files {
		// 接入机器的安装命令连的是当前打开的这个看板
		if name == "api.ts" || name == "pages/machines.tsx" || name == "pages/settings.tsx" {
			continue
		}
		if strings.Contains(src, "location.origin") {
			t.Errorf("ui/src/%s 用了地址栏里的地址，给别人用的要用 SITE、API_BASE", name)
		}
	}
	src, err := os.ReadFile("../openapi/openapi.go")
	if err != nil {
		t.Fatal(err)
	}
	_, rest, _ := strings.Cut(string(src), "allowed := map[string]bool{")
	block, _, _ := strings.Cut(rest, "}")
	fields := regexp.MustCompile(`"([a-z_]+)": true`).FindAllStringSubmatch(block, -1)
	if len(fields) < 5 {
		t.Fatalf("没读到后端支持的字段：%q", block)
	}
	for _, f := range fields {
		wantSource(t, files, "pages/docs.tsx", `["`+f[1]+`", `)
	}
}

// POST /api/accounts/{email}/limits：五个字段都要给；Ctl 校验失败按 400/404 回。
func TestSetLimitsRoute(t *testing.T) {
	e := newEnv(t, nil)
	target := "/api/accounts/a%40example.com/limits"
	for _, body := range []string{
		`{}`,
		`{"priority":1,"maxConcurrency":0,"weight":1,"loadFactor":0}`,
		`{"priority":1,"maxConcurrency":0,"weight":1,"loadFactor":0,"routingOff":null}`,
		`{"priority":"1","maxConcurrency":0,"weight":1,"loadFactor":0,"routingOff":false}`,
	} {
		if rec := e.do("POST", target, body, true); rec.Code != http.StatusBadRequest {
			t.Fatalf("%s 应 400：%d %s", body, rec.Code, rec.Body.String())
		}
	}
	full := `{"priority":2,"maxConcurrency":5,"weight":3,"loadFactor":1.5,"routingOff":true}`
	if rec := e.do("POST", target, full, false); rec.Code != http.StatusForbidden {
		t.Fatalf("不带 CSRF 头应 403：%d", rec.Code)
	}
	if len(e.ctl.Calls()) != 0 {
		t.Fatalf("无效请求不该调 Ctl：%v", e.ctl.Calls())
	}
	rec := e.do("POST", target, full, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("保存调度：%d %s", rec.Code, rec.Body.String())
	}
	if calls := e.ctl.Calls(); len(calls) != 1 || calls[0] != "SetLimits a@example.com 2 5 3 1.5 true" {
		t.Fatalf("SetLimits 调用不对：%v", calls)
	}
	e.ctl.err = fmt.Errorf("%w：账号不存在", model.ErrNotFound)
	if rec := e.do("POST", target, full, true); rec.Code != http.StatusNotFound {
		t.Fatalf("ErrNotFound 应 404：%d %s", rec.Code, rec.Body.String())
	}
	e.ctl.err = fmt.Errorf("%w：权重要在 1 到 1000 之间", model.ErrInvalid)
	if rec := e.do("POST", target, full, true); rec.Code != http.StatusBadRequest {
		t.Fatalf("ErrInvalid 应 400：%d %s", rec.Code, rec.Body.String())
	}
}

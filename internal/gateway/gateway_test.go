package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/store"
)

type fakeRotator struct{}

func (fakeRotator) Pick(context.Context, model.Group, []string) (model.Lease, error) {
	return model.Lease{Email: "a@example.com", AccessToken: "token", Project: "project"}, nil
}
func (fakeRotator) Token(context.Context, string, bool) (string, error) { return "token", nil }
func (fakeRotator) Report(context.Context, model.Attempt) bool          { return false }

type fakeMachines struct {
	byHash              map[string]model.Machine
	created             []model.Machine
	touched             int
	lookupErr, touchErr error
}

func (f *fakeMachines) CreateMachine(_ context.Context, m model.Machine) error {
	f.created = append(f.created, m)
	f.byHash[m.TokenHash] = m
	return nil
}
func (f *fakeMachines) GetMachineByTokenHash(_ context.Context, h string) (model.Machine, error) {
	if f.lookupErr != nil {
		return model.Machine{}, f.lookupErr
	}
	m, ok := f.byHash[h]
	if !ok {
		return model.Machine{}, model.ErrNotFound
	}
	return m, nil
}
func (f *fakeMachines) TouchMachine(_ context.Context, id, ip, version string, at time.Time) error {
	f.touched++
	return f.touchErr
}

func newTestGateway(t *testing.T) (*Gateway, *fakeMachines) {
	t.Helper()
	machines := &fakeMachines{byHash: map[string]model.Machine{}}
	g, err := New(Config{Rotator: fakeRotator{}, Machines: machines, BootstrapToken: "bootstrap", PublicEnabled: true})
	if err != nil {
		t.Fatal(err)
	}
	return g, machines
}

func TestHealth(t *testing.T) {
	g, _ := newTestGateway(t)
	rr := httptest.NewRecorder()
	g.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/gateway/v1/health", nil))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"ok":true`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
	}
}

func TestRegisterAndAuthenticate(t *testing.T) {
	g, machines := newTestGateway(t)
	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/gateway/v1/register", strings.NewReader(`{"token":"bootstrap","name":"laptop"}`))
	g.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusCreated {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
	}
	if len(machines.created) != 1 || machines.created[0].Name != "laptop" {
		t.Fatalf("machines=%+v", machines.created)
	}
	if machines.created[0].TokenHash == "" {
		t.Fatal("missing token hash")
	}
	rr = httptest.NewRecorder()
	g.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/gateway/v1/register", strings.NewReader(`{"token":"bad"}`)))
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("bad token status=%d", rr.Code)
	}
}

func TestGatewayMachineErrors(t *testing.T) {
	missing := fmt.Errorf("机器记录: %w", model.ErrNotFound)
	unavailable := errors.New("storage failure details")
	for _, tc := range []struct {
		lookup, touch error
		disabled      bool
		want          int
	}{
		{disabled: true, want: http.StatusUnauthorized},
		{lookup: missing, want: http.StatusUnauthorized},
		{touch: missing, want: http.StatusUnauthorized},
		{lookup: unavailable, want: http.StatusInternalServerError},
		{touch: unavailable, want: http.StatusInternalServerError},
	} {
		machines := &fakeMachines{byHash: map[string]model.Machine{}, lookupErr: tc.lookup, touchErr: tc.touch}
		token := machinePrefix + "test-token"
		machines.byHash[MachineTokenHash(token)] = model.Machine{ID: "m1", Enabled: !tc.disabled}
		var logs strings.Builder
		g, err := New(Config{Rotator: fakeRotator{}, Machines: machines, PublicEnabled: true,
			Log: slog.New(slog.NewTextHandler(&logs, nil)),
			Dial: func(context.Context, string, string) (net.Conn, error) {
				t.Error("机器检查失败后不应连接上游")
				return nil, unavailable
			}})
		if err != nil {
			t.Fatal(err)
		}
		h := g.Handler()
		for _, path := range []string{"heartbeat", "forward", "tunnel"} {
			req := httptest.NewRequest(http.MethodPost, "/gateway/v1/"+path, nil)
			req.Header.Set("Authorization", "Bearer "+token)
			req.Header.Set("X-Agy-Session", "s1")
			req.Header.Set("X-Agy-Target-Host", "daily-cloudcode-pa.googleapis.com")
			req.Header.Set("X-Agy-Target-Path", "/x")
			req.Header.Set("X-Agy-Tunnel-Addr", "www.googleapis.com:443")
			rr := &deadlineErrResponseWriter{ResponseRecorder: httptest.NewRecorder()}
			h.ServeHTTP(rr, req)
			if rr.Code != tc.want || strings.Contains(rr.Body.String(), unavailable.Error()) {
				t.Errorf("%s lookup=%v touch=%v: status=%d body=%s，期望 %d", path, tc.lookup, tc.touch, rr.Code, rr.Body, tc.want)
			}
		}
		// 响应里没有具体原因，存储故障要能在日志里查到；机器无效不算故障。
		wantLogs := 0
		if tc.want == http.StatusInternalServerError {
			wantLogs = 3
		}
		if n := strings.Count(logs.String(), unavailable.Error()); n != wantLogs {
			t.Errorf("lookup=%v touch=%v: 记录了 %d 条故障日志，期望 %d", tc.lookup, tc.touch, n, wantLogs)
		}
		if (tc.lookup != nil || tc.disabled) && machines.touched != 0 {
			t.Error("查询失败或机器已禁用时不应更新机器")
		}
	}
}

func TestForwardRejectsInvalidTargetBeforeReadingBody(t *testing.T) {
	g, machines := newTestGateway(t)
	// 注册一个合法机器，返回 token 的哈希只在测试中生成。
	token := machinePrefix + "test-token"
	m := model.Machine{ID: "m1", Enabled: true, TokenHash: MachineTokenHash(token)}
	machines.byHash[m.TokenHash] = m
	req := httptest.NewRequest(http.MethodPost, "/gateway/v1/forward", strings.NewReader("bad"))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Agy-Session", "s1")
	req.Header.Set("X-Agy-Target-Host", "evil.example")
	req.Header.Set("X-Agy-Target-Path", "/x")
	rr := httptest.NewRecorder()
	g.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusForbidden {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
	}
	if machines.touched != 0 {
		t.Fatalf("invalid target touched machine")
	}
}

const (
	testReadTimeout  = 500 * time.Millisecond
	testWriteTimeout = 700 * time.Millisecond
	testChunks       = 16
	testChunkGap     = 100 * time.Millisecond // 总时长约 1.6s，超过两个超时
)

// newTimeoutServer 用和 serve 命令相同的方式给整个服务设置读写超时，只是时间缩短。
func newTimeoutServer(t *testing.T, g *Gateway) *httptest.Server {
	t.Helper()
	s := httptest.NewUnstartedServer(g.Handler())
	s.Config.ReadTimeout = testReadTimeout
	s.Config.WriteTimeout = testWriteTimeout
	s.Start()
	t.Cleanup(s.Close)
	return s
}

func registerTestMachine(machines *fakeMachines) string {
	token := machinePrefix + "test-token"
	m := model.Machine{ID: "m1", Enabled: true, TokenHash: MachineTokenHash(token)}
	machines.byHash[m.TokenHash] = m
	return token
}

// writeSlowly 分块写满 testChunks 个字节，返回写入成功的字节数。
func writeSlowly(w io.Writer, flush func()) int {
	for i := range testChunks {
		if _, err := w.Write([]byte("x")); err != nil {
			return i
		}
		flush()
		time.Sleep(testChunkGap)
	}
	return testChunks
}

func TestForwardStreamOutlivesServerTimeouts(t *testing.T) {
	g, machines := newTestGateway(t)
	token := registerTestMachine(machines)
	g.proxy = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusOK)
		rc := http.NewResponseController(w)
		writeSlowly(w, func() { _ = rc.Flush() })
	})
	s := newTimeoutServer(t, g)

	req, err := http.NewRequest(http.MethodPost, s.URL+"/gateway/v1/forward", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Agy-Session", "s1")
	req.Header.Set("X-Agy-Target-Host", "daily-cloudcode-pa.googleapis.com")
	req.Header.Set("X-Agy-Target-Path", "/v1internal:streamGenerateContent?alt=sse")
	resp, err := s.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil || len(body) != testChunks {
		t.Fatalf("流式响应被截断：收到 %d/%d 字节，err=%v", len(body), testChunks, err)
	}
}

// closeSpy 在中心端关闭上游连接时关闭 closed。
type closeSpy struct {
	*net.TCPConn
	once   sync.Once
	closed chan struct{}
}

func (c *closeSpy) Close() error {
	c.once.Do(func() { close(c.closed) })
	return c.TCPConn.Close()
}

// openTunnel 经真实 http.Server 打开隧道，上游连接交给 upstream 处理。
// 返回的 channel 在中心端关闭上游连接时关闭。
func openTunnel(t *testing.T, ctx context.Context, body io.Reader, upstream func(net.Conn)) (*http.Response, <-chan struct{}) {
	t.Helper()
	g, machines := newTestGateway(t)
	token := registerTestMachine(machines)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		upstream(c)
	}()
	closed := make(chan struct{})
	g.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
		var d net.Dialer
		c, err := d.DialContext(ctx, network, ln.Addr().String())
		if err != nil {
			return nil, err
		}
		return &closeSpy{TCPConn: c.(*net.TCPConn), closed: closed}, nil
	}
	s := newTimeoutServer(t, g)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.URL+"/gateway/v1/tunnel", body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Agy-Session", "s1")
	req.Header.Set("X-Agy-Tunnel-Addr", "www.googleapis.com:443")
	resp, err := s.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp, closed
}

func TestTunnelOutlivesServerTimeouts(t *testing.T) {
	pr, pw := io.Pipe()
	defer pr.Close()
	sent := make(chan int, 1)
	go func() {
		n := writeSlowly(pw, func() {})
		_ = pw.Close()
		sent <- n
	}()
	// 上游原样回写收到的内容，同时覆盖上行和下行。
	resp, _ := openTunnel(t, context.Background(), pr, func(c net.Conn) { _, _ = io.Copy(c, c) })
	body, err := io.ReadAll(resp.Body)
	_ = pr.Close()
	if n := <-sent; err != nil || n != testChunks || len(body) != testChunks {
		t.Fatalf("隧道被截断：上行 %d 下行 %d，应为 %d，err=%v", n, len(body), testChunks, err)
	}
}

func TestTunnelEndsWhenUpstreamCloses(t *testing.T) {
	pr, pw := io.Pipe() // 客户端不发数据，也不关闭请求体
	defer pw.Close()
	resp, _ := openTunnel(t, context.Background(), pr, func(c net.Conn) { _, _ = c.Write([]byte("bye")) })
	done := make(chan string, 1)
	go func() {
		b, _ := io.ReadAll(resp.Body)
		done <- string(b)
	}()
	select {
	case got := <-done:
		if got != "bye" {
			t.Fatalf("收到 %q，应为 bye", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("上游关闭后客户端没有收到断开")
	}
}

func TestTunnelClosesUpstreamWhenClientLeaves(t *testing.T) {
	pr, pw := io.Pipe()
	defer pw.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	release := make(chan struct{})
	defer close(release)
	// 上游收到半关闭后既不发数据也不断开。
	_, closed := openTunnel(t, ctx, pr, func(net.Conn) { <-release })
	cancel()
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("客户端断开后没有关闭上游连接")
	}
}

func openTestStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "gateway.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func postRegister(h http.Handler, body string) *httptest.ResponseRecorder {
	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/gateway/v1/register", strings.NewReader(body))
	h.ServeHTTP(rr, req)
	return rr
}

func TestRegisterSettingsConcurrentOnce(t *testing.T) {
	st := openTestStore(t)
	const bootstrap = "agy_bootstrap_concurrent_once"
	if err := st.SetSetting(context.Background(), "gateway.bootstrap_token", bootstrap); err != nil {
		t.Fatal(err)
	}
	g, err := New(Config{Rotator: fakeRotator{}, Machines: st, Settings: st, PublicEnabled: true})
	if err != nil {
		t.Fatal(err)
	}
	h := g.Handler()

	const workers = 10
	type result struct {
		code int
		body string
	}
	start := make(chan struct{})
	results := make(chan result, workers)
	var wg sync.WaitGroup
	for i := range workers {
		wg.Go(func() {
			<-start
			rr := postRegister(h, fmt.Sprintf(`{"token":%q,"name":"node-%d"}`, bootstrap, i))
			results <- result{code: rr.Code, body: rr.Body.String()}
		})
	}
	close(start)
	wg.Wait()
	close(results)

	var (
		created  int
		disabled int
		winner   registerResponse
	)
	for res := range results {
		switch res.code {
		case http.StatusCreated:
			created++
			if err := json.Unmarshal([]byte(res.body), &winner); err != nil {
				t.Fatalf("解析 201 响应失败: %v body=%s", err, res.body)
			}
		case http.StatusNotFound:
			disabled++
		default:
			t.Fatalf("并发注册返回了意外状态码 %d: %s", res.code, res.body)
		}
	}
	if created != 1 || disabled != workers-1 {
		t.Fatalf("并发注册结果 created=%d disabled=%d, want 1 and %d", created, disabled, workers-1)
	}
	if winner.MachineID == "" || winner.MachineToken == "" {
		t.Fatalf("成功响应缺少字段: %+v", winner)
	}

	machines, err := st.ListMachines(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(machines) != 1 || machines[0].ID != winner.MachineID {
		t.Fatalf("数据库机器记录异常: %+v, winner=%+v", machines, winner)
	}
	if got, err := st.GetSetting(context.Background(), "gateway.bootstrap_token"); err != nil || got != "" {
		t.Fatalf("消费后 gateway.bootstrap_token=%q err=%v, want empty", got, err)
	}

	// 获胜的机器 token 可正常通过鉴权。
	hbReq := httptest.NewRequest(http.MethodPost, "/gateway/v1/heartbeat", nil)
	hbReq.Header.Set("Authorization", "Bearer "+winner.MachineToken)
	hbRR := httptest.NewRecorder()
	h.ServeHTTP(hbRR, hbReq)
	if hbRR.Code != http.StatusOK {
		t.Fatalf("heartbeat status=%d body=%s", hbRR.Code, hbRR.Body)
	}
}

func TestRegisterSettingsDisabledAndNewerTokenSurvives(t *testing.T) {
	st := openTestStore(t)
	g, err := New(Config{Rotator: fakeRotator{}, Machines: st, Settings: st, PublicEnabled: true})
	if err != nil {
		t.Fatal(err)
	}
	h := g.Handler()
	admin := AdminHandler(AdminConfig{Registry: st, Settings: st})

	// 未设置与空串均返回 404（含畸形请求体，保持既有状态码优先级）且不写入机器。
	for _, body := range []string{`{"token":"any","name":"n0"}`, `{not-json`} {
		if rr := postRegister(h, body); rr.Code != http.StatusNotFound {
			t.Fatalf("未设置令牌 body=%q status=%d resp=%s, want 404", body, rr.Code, rr.Body)
		}
	}
	if err := st.SetSetting(context.Background(), "gateway.bootstrap_token", ""); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{`{"token":"any","name":"n0"}`, `{not-json`} {
		if rr := postRegister(h, body); rr.Code != http.StatusNotFound {
			t.Fatalf("空令牌 body=%q status=%d resp=%s, want 404", body, rr.Code, rr.Body)
		}
	}

	// 开启后，非法 JSON 返回 400 且保留原令牌不被消耗。
	if err := st.SetSetting(context.Background(), "gateway.bootstrap_token", "old-bootstrap-token"); err != nil {
		t.Fatal(err)
	}
	if rr := postRegister(h, `{not-json`); rr.Code != http.StatusBadRequest {
		t.Fatalf("非法 JSON status=%d body=%s, want 400", rr.Code, rr.Body)
	}
	if got, err := st.GetSetting(context.Background(), "gateway.bootstrap_token"); err != nil || got != "old-bootstrap-token" {
		t.Fatalf("非法 JSON 后原令牌被改动: got=%q err=%v", got, err)
	}

	// 管理员轮换签发新令牌；旧令牌注册应返回 401 且保留新令牌。
	rotRR := httptest.NewRecorder()
	admin.ServeHTTP(rotRR, httptest.NewRequest(http.MethodPost, "/api/admin/bootstrap", nil))
	if rotRR.Code != http.StatusOK {
		t.Fatalf("admin bootstrap status=%d body=%s", rotRR.Code, rotRR.Body)
	}
	var rotated struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(rotRR.Body.Bytes(), &rotated); err != nil || rotated.Token == "" {
		t.Fatalf("解析轮换令牌失败: %v body=%s", err, rotRR.Body)
	}

	if rr := postRegister(h, `{"token":"old-bootstrap-token","name":"stale"}`); rr.Code != http.StatusUnauthorized {
		t.Fatalf("旧令牌 status=%d body=%s, want 401", rr.Code, rr.Body)
	}
	if got, err := st.GetSetting(context.Background(), "gateway.bootstrap_token"); err != nil || got != rotated.Token {
		t.Fatalf("旧令牌尝试破坏了新令牌: got=%q want=%q err=%v", got, rotated.Token, err)
	}
	if list, err := st.ListMachines(context.Background()); err != nil || len(list) != 0 {
		t.Fatalf("失败尝试后机器数应为 0: %+v err=%v", list, err)
	}

	// 新令牌仍可一次性注册成功。
	if rr := postRegister(h, fmt.Sprintf(`{"token":%q,"name":"fresh"}`, rotated.Token)); rr.Code != http.StatusCreated {
		t.Fatalf("新令牌注册 status=%d body=%s, want 201", rr.Code, rr.Body)
	}
	if got, err := st.GetSetting(context.Background(), "gateway.bootstrap_token"); err != nil || got != "" {
		t.Fatalf("新令牌消费后应清空: %q err=%v", got, err)
	}
	if list, err := st.ListMachines(context.Background()); err != nil || len(list) != 1 {
		t.Fatalf("机器数应为 1: %+v err=%v", list, err)
	}
}

func TestRegisterSettingsDoesNotFallBackToStaticToken(t *testing.T) {
	st := openTestStore(t)
	g, err := New(Config{
		Rotator:        fakeRotator{},
		Machines:       st,
		Settings:       st,
		BootstrapToken: "static-env-token",
		PublicEnabled:  true,
	})
	if err != nil {
		t.Fatal(err)
	}
	h := g.Handler()

	// 未设置 gateway.bootstrap_token 时，即使配置了静态 BootstrapToken 也必须返回 404。
	if rr := postRegister(h, `{"token":"static-env-token","name":"m0"}`); rr.Code != http.StatusNotFound {
		t.Fatalf("未设置设置态令牌时不应回退到静态令牌: status=%d body=%s", rr.Code, rr.Body)
	}

	// 一次性令牌消费后，同样不得回退到静态 BootstrapToken。
	if err := st.SetSetting(context.Background(), "gateway.bootstrap_token", "once-token"); err != nil {
		t.Fatal(err)
	}
	if rr := postRegister(h, `{"token":"once-token","name":"m1"}`); rr.Code != http.StatusCreated {
		t.Fatalf("一次性令牌注册失败: status=%d body=%s", rr.Code, rr.Body)
	}
	if rr := postRegister(h, `{"token":"static-env-token","name":"m2"}`); rr.Code != http.StatusNotFound {
		t.Fatalf("消费后不应回退到静态令牌: status=%d body=%s", rr.Code, rr.Body)
	}
	if list, err := st.ListMachines(context.Background()); err != nil || len(list) != 1 {
		t.Fatalf("机器数应为 1: %+v err=%v", list, err)
	}
}

func TestRegisterSettingsConcurrentAdminRotationPreservesNewToken(t *testing.T) {
	st := openTestStore(t)
	g, err := New(Config{Rotator: fakeRotator{}, Machines: st, Settings: st, PublicEnabled: true})
	if err != nil {
		t.Fatal(err)
	}
	h := g.Handler()

	// 无论旧令牌注册与管理员轮换谁先进入 SQLite 事务，新签发的令牌都不应被旧注册的清理动作误删。
	for round := range 8 {
		oldTok := fmt.Sprintf("old-tok-%d", round)
		newTok := fmt.Sprintf("new-tok-%d", round)
		if err := st.SetSetting(context.Background(), "gateway.bootstrap_token", oldTok); err != nil {
			t.Fatal(err)
		}

		start := make(chan struct{})
		regCode := make(chan int, 1)
		rotErr := make(chan error, 1)
		var wg sync.WaitGroup
		wg.Go(func() {
			<-start
			rr := postRegister(h, fmt.Sprintf(`{"token":%q,"name":"old-%d"}`, oldTok, round))
			regCode <- rr.Code
		})
		wg.Go(func() {
			<-start
			rotErr <- st.SetSetting(context.Background(), "gateway.bootstrap_token", newTok)
		})
		close(start)
		wg.Wait()

		if err := <-rotErr; err != nil {
			t.Fatalf("round %d rotate err: %v", round, err)
		}
		code := <-regCode
		if code != http.StatusCreated && code != http.StatusUnauthorized {
			t.Fatalf("round %d old token status=%d, want 201 or 401", round, code)
		}
		if got, err := st.GetSetting(context.Background(), "gateway.bootstrap_token"); err != nil || got != newTok {
			t.Fatalf("round %d: 新令牌被覆盖 got=%q want=%q err=%v", round, got, newTok, err)
		}
		if rr := postRegister(h, fmt.Sprintf(`{"token":%q,"name":"new-%d"}`, newTok, round)); rr.Code != http.StatusCreated {
			t.Fatalf("round %d: 新令牌无法兑换 status=%d body=%s", round, rr.Code, rr.Body)
		}
	}
}

type stubAtomicRegistrar struct {
	fakeMachines
	token  string
	regErr error
}

func (s *stubAtomicRegistrar) GetSetting(context.Context, string) (string, error) {
	return s.token, nil
}
func (s *stubAtomicRegistrar) SetSetting(context.Context, string, string) error { return nil }
func (s *stubAtomicRegistrar) RegisterMachineWithBootstrap(context.Context, string, model.Machine) error {
	return s.regErr
}

func TestRegisterSettingsErrorMapping(t *testing.T) {
	t.Run("底层数据库关闭时返回 500", func(t *testing.T) {
		st, err := store.Open(filepath.Join(t.TempDir(), "closed.db"))
		if err != nil {
			t.Fatal(err)
		}
		if err := st.Close(); err != nil {
			t.Fatal(err)
		}
		g, err := New(Config{Rotator: fakeRotator{}, Machines: st, Settings: st, PublicEnabled: true})
		if err != nil {
			t.Fatal(err)
		}
		if rr := postRegister(g.Handler(), `{"token":"any","name":"n"}`); rr.Code != http.StatusInternalServerError {
			t.Fatalf("closed store status=%d body=%s, want 500", rr.Code, rr.Body)
		}
	})

	t.Run("机器唯一约束冲突返回 409", func(t *testing.T) {
		stub := &stubAtomicRegistrar{
			fakeMachines: fakeMachines{byHash: map[string]model.Machine{}},
			token:        "tok",
			regErr:       model.ErrConflict,
		}
		g, err := New(Config{Rotator: fakeRotator{}, Machines: stub, Settings: stub, PublicEnabled: true})
		if err != nil {
			t.Fatal(err)
		}
		if rr := postRegister(g.Handler(), `{"token":"tok","name":"n"}`); rr.Code != http.StatusConflict {
			t.Fatalf("conflict status=%d body=%s, want 409", rr.Code, rr.Body)
		}
	})

	t.Run("原子事务内部非冲突错误返回 500", func(t *testing.T) {
		stub := &stubAtomicRegistrar{
			fakeMachines: fakeMachines{byHash: map[string]model.Machine{}},
			token:        "tok",
			regErr:       errors.New("sqlite io error"),
		}
		g, err := New(Config{Rotator: fakeRotator{}, Machines: stub, Settings: stub, PublicEnabled: true})
		if err != nil {
			t.Fatal(err)
		}
		if rr := postRegister(g.Handler(), `{"token":"tok","name":"n"}`); rr.Code != http.StatusInternalServerError {
			t.Fatalf("internal error status=%d body=%s, want 500", rr.Code, rr.Body)
		}
	})
}

func TestRegisterStaticBootstrapCompatibility(t *testing.T) {
	t.Run("空静态令牌直接返回 404", func(t *testing.T) {
		g, err := New(Config{Rotator: fakeRotator{}, Machines: newSyncMachines(), PublicEnabled: true})
		if err != nil {
			t.Fatal(err)
		}
		if rr := postRegister(g.Handler(), `{bad`); rr.Code != http.StatusNotFound {
			t.Fatalf("empty static bootstrap status=%d body=%s, want 404", rr.Code, rr.Body)
		}
	})

	t.Run("静态令牌支持多次重复注册", func(t *testing.T) {
		g, machines := newTestGateway(t)
		h := g.Handler()
		for i := range 2 {
			rr := postRegister(h, fmt.Sprintf(`{"token":"bootstrap","name":"m-%d"}`, i))
			if rr.Code != http.StatusCreated {
				t.Fatalf("第 %d 次静态注册 status=%d body=%s", i+1, rr.Code, rr.Body)
			}
		}
		if len(machines.created) != 2 {
			t.Fatalf("静态令牌应允许创建 2 台机器，实际 %d", len(machines.created))
		}
		if rr := postRegister(h, `{"token":"wrong"}`); rr.Code != http.StatusUnauthorized {
			t.Fatalf("错误静态令牌 status=%d, want 401", rr.Code)
		}
	})
}

func TestNewValidatesAtomicSettingsStore(t *testing.T) {
	st1 := openTestStore(t)
	st2 := openTestStore(t)
	var typedNilStore *store.Store

	cases := []struct {
		name     string
		machines MachineRegistry
		settings SettingsStore
	}{
		{name: "non-atomic machines fake with settings", machines: newSyncMachines(), settings: st1},
		{name: "split store instances", machines: st1, settings: st2},
		{name: "typed-nil machines store", machines: typedNilStore, settings: nil},
		{name: "typed-nil machines and settings store", machines: typedNilStore, settings: typedNilStore},
		{name: "typed-nil settings store", machines: st1, settings: typedNilStore},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := New(Config{Rotator: fakeRotator{}, Machines: tc.machines, Settings: tc.settings}); err == nil {
				t.Fatalf("New 应拒绝 %s，但初始化成功", tc.name)
			}
		})
	}
}

// 转发和隧道都要用配置的 Dial 出网，漏掉一条就会绕过上游代理。
func TestGatewayUsesConfiguredDial(t *testing.T) {
	machines := &fakeMachines{byHash: map[string]model.Machine{}}
	token := registerTestMachine(machines)
	var mu sync.Mutex
	var dialed []string
	g, err := New(Config{Rotator: fakeRotator{}, Machines: machines, PublicEnabled: true,
		Dial: func(_ context.Context, _, addr string) (net.Conn, error) {
			mu.Lock()
			defer mu.Unlock()
			dialed = append(dialed, addr)
			return nil, errors.New("上游代理不可用")
		}})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(g.Handler())
	t.Cleanup(srv.Close)
	for _, tc := range []struct {
		path   string
		header map[string]string
		want   string
	}{
		{"/gateway/v1/forward", map[string]string{"X-Agy-Target-Host": "daily-cloudcode-pa.googleapis.com", "X-Agy-Target-Path": "/v1internal:generateContent"}, "daily-cloudcode-pa.googleapis.com:443"},
		{"/gateway/v1/tunnel", map[string]string{"X-Agy-Tunnel-Addr": "www.googleapis.com:443"}, "www.googleapis.com:443"},
	} {
		req, err := http.NewRequest(http.MethodPost, srv.URL+tc.path, strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Agy-Session", "s1")
		for k, v := range tc.header {
			req.Header.Set(k, v)
		}
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		mu.Lock()
		if resp.StatusCode != http.StatusBadGateway || len(dialed) == 0 || dialed[len(dialed)-1] != tc.want {
			t.Errorf("%s：status=%d dialed=%v", tc.path, resp.StatusCode, dialed)
		}
		dialed = nil
		mu.Unlock()
	}
}

package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/lease"
	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/store"
)

// sequenceRotator 每次 Pick 给出下一个账号，LeaseFor 返回指定账号。
type sequenceRotator struct {
	fakeRotator
	emails []string
}

func (r *sequenceRotator) Pick(context.Context, model.Group, []string) (model.Lease, error) {
	email := r.emails[0]
	r.emails = r.emails[1:]
	return model.Lease{Email: email, AccessToken: "token", Project: "project"}, nil
}

func (r *sequenceRotator) LeaseFor(_ context.Context, email string, _ model.Group) (model.Lease, error) {
	return model.Lease{Email: email, AccessToken: "token", Project: "project"}, nil
}

func TestAdminReleaseClearsActiveLease(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	rot := &sequenceRotator{emails: []string{"a@example.com", "b@example.com"}}
	sessions, err := lease.New(lease.Config{Base: rot, Accounts: rot, Store: st})
	if err != nil {
		t.Fatal(err)
	}
	ctx := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: "s1"})
	pick := func(want string) {
		t.Helper()
		l, err := sessions.Pick(ctx, model.GroupGemini, nil)
		if err != nil {
			t.Fatal(err)
		}
		if l.Email != want {
			t.Fatalf("选中 %s，应为 %s", l.Email, want)
		}
	}
	active := func(want int) {
		t.Helper()
		items, err := st.ListGatewaySessions(context.Background(), false)
		if err != nil {
			t.Fatal(err)
		}
		if len(items) != want {
			t.Fatalf("活跃会话 %d 个，应为 %d", len(items), want)
		}
	}
	h := AdminHandler(AdminConfig{Registry: st, Settings: st, Sessions: sessions})
	release := func() {
		t.Helper()
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/api/admin/sessions/release",
			strings.NewReader(`{"machine_id":"m1","session_id":"s1","group":"gemini"}`)))
		if rr.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
		}
	}

	pick("a@example.com")
	pick("a@example.com") // 未释放时保持原账号
	active(1)
	release()
	active(0)
	pick("b@example.com")
	active(1)

	// 服务重启后内存里没有租约，仍要能把数据库里的旧会话标成已释放。
	h = AdminHandler(AdminConfig{Registry: st, Settings: st})
	release()
	active(0)
}

func TestAdminDeleteMachineClearsActiveLeases(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	for _, m := range []model.Machine{
		{ID: "m1", Name: "one", TokenHash: "h1", TokenPrefix: "p1", Enabled: true, CreatedAt: now},
		{ID: "m2", Name: "two", TokenHash: "h2", TokenPrefix: "p2", Enabled: true, CreatedAt: now},
	} {
		if err := st.CreateMachine(context.Background(), m); err != nil {
			t.Fatal(err)
		}
	}

	rot := &sequenceRotator{emails: []string{
		"a@example.com", "b@example.com", "c@example.com",
		"d@example.com", "e@example.com", "f@example.com",
	}}
	sessions, err := lease.New(lease.Config{Base: rot, Accounts: rot, Store: st})
	if err != nil {
		t.Fatal(err)
	}
	m1s1 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: "s1"})
	m1s2 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: "s2"})
	m2s1 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m2", SessionID: "s1"})

	pick := func(ctx context.Context, g model.Group, want string) {
		t.Helper()
		l, err := sessions.Pick(ctx, g, nil)
		if err != nil {
			t.Fatal(err)
		}
		if l.Email != want {
			t.Fatalf("选中 %s，应为 %s", l.Email, want)
		}
	}

	pick(m1s1, model.GroupGemini, "a@example.com")
	pick(m1s2, model.Group3P, "b@example.com")
	pick(m2s1, model.GroupGemini, "c@example.com")

	h := AdminHandler(AdminConfig{Registry: st, Settings: st, Sessions: sessions})
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodDelete, "/api/admin/machines/m1", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("删除机器状态码 = %d body=%s", rr.Code, rr.Body)
	}

	items, err := st.ListGatewaySessions(context.Background(), false)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].MachineID != "m2" {
		t.Fatalf("数据库应只剩 m2 会话，got=%+v", items)
	}

	// m2 仍保留原租约，m1 内存租约已清空并触发重选。
	pick(m2s1, model.GroupGemini, "c@example.com")
	pick(m1s1, model.GroupGemini, "d@example.com")
	pick(m1s2, model.Group3P, "e@example.com")

	// 再次删除已不存在的机器仍应返回 404 且清掉残留内存租约。
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodDelete, "/api/admin/machines/m1", nil))
	if rr.Code != http.StatusNotFound {
		t.Fatalf("重复删除状态码 = %d，期望 404", rr.Code)
	}
	pick(m1s1, model.GroupGemini, "f@example.com")

	// Sessions 为 nil 时删除机器同样正常工作。
	hNil := AdminHandler(AdminConfig{Registry: st, Settings: st})
	rr = httptest.NewRecorder()
	hNil.ServeHTTP(rr, httptest.NewRequest(http.MethodDelete, "/api/admin/machines/m2", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("Sessions 为 nil 时删除状态码 = %d body=%s", rr.Code, rr.Body)
	}
}

func TestAdminSessionsFiltersExpiredIdle(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	base := time.Date(2026, 12, 28, 8, 0, 0, 0, time.UTC)
	now := base
	clock := func() time.Time { return now }

	rot := &sequenceRotator{emails: []string{"a@example.com", "b@example.com", "c@example.com"}}
	sessions, err := lease.New(lease.Config{Base: rot, Accounts: rot, Store: st, Idle: 10 * time.Minute, Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	pick := func(sid string) {
		t.Helper()
		ctx := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: sid})
		if _, err := sessions.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
	}

	// s-old 在 T+0 创建，s-edge 在 T+5m 创建，s-fresh 在 T+10m 创建。
	pick("s-old")
	now = base.Add(5 * time.Minute)
	pick("s-edge")
	now = base.Add(10 * time.Minute)
	pick("s-fresh")

	// T+15m（Idle=10m）：s-old 空闲 15m 过期，s-edge 刚好空闲 10m 仍活跃，s-fresh 空闲 5m 活跃。
	now = base.Add(15 * time.Minute)
	h := AdminHandler(AdminConfig{Registry: st, Settings: st, Sessions: sessions, SessionIdle: 10 * time.Minute, Now: clock})
	getSessions := func(handler http.Handler) (string, []model.GatewaySession) {
		t.Helper()
		rr := httptest.NewRecorder()
		handler.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/api/admin/sessions", nil))
		if rr.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
		}
		var out []model.GatewaySession
		if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil {
			t.Fatalf("unmarshal: %v body=%s", err, rr.Body)
		}
		return strings.TrimSpace(rr.Body.String()), out
	}

	_, got := getSessions(h)
	if len(got) != 2 || got[0].SessionID != "s-fresh" || got[1].SessionID != "s-edge" {
		t.Fatalf("应仅返回 [s-fresh, s-edge]，实际 got=%+v", got)
	}
	// GET 必须严格只读，不修改数据库中的 released_at。
	rawOld, err := st.GetGatewaySession(context.Background(), "m1", "s-old", model.GroupGemini)
	if err != nil || !rawOld.ReleasedAt.IsZero() {
		t.Fatalf("GET 不应改写数据库记录: %+v err=%v", rawOld, err)
	}

	// 推进 1ns，s-edge 超过 10m 边界被过滤，与 lease.Scheduler.expireLocked 保持一致。
	now = base.Add(15*time.Minute + time.Nanosecond)
	_, got = getSessions(h)
	if len(got) != 1 || got[0].SessionID != "s-fresh" {
		t.Fatalf("超过边界 1ns 后应仅剩 s-fresh，实际 got=%+v", got)
	}

	// 全部会话都过期时应返回 JSON 空数组 [] 而非 null。
	now = base.Add(25 * time.Minute)
	body, got := getSessions(h)
	if body != "[]" || len(got) != 0 {
		t.Fatalf("全部过期应返回 []，got body=%q len=%d", body, len(got))
	}

	// SessionIdle 未设置（<=0）时默认 30 分钟：T+35m 时 s-old(35m) 被过滤，s-edge(30m) 与 s-fresh(25m) 保留。
	now = base.Add(35 * time.Minute)
	hDefault := AdminHandler(AdminConfig{Registry: st, Settings: st, Now: clock})
	_, got = getSessions(hDefault)
	if len(got) != 2 || got[0].SessionID != "s-fresh" || got[1].SessionID != "s-edge" {
		t.Fatalf("默认 30m 过滤结果异常: got=%+v", got)
	}
}

type stubAdminRegistry struct {
	sessions []model.GatewaySession
	err      error
}

func (s *stubAdminRegistry) ListMachines(context.Context) ([]model.Machine, error) { return nil, nil }
func (s *stubAdminRegistry) SetMachineEnabled(context.Context, string, bool) error { return nil }
func (s *stubAdminRegistry) DeleteMachine(context.Context, string) error           { return nil }
func (s *stubAdminRegistry) ListGatewaySessions(context.Context, bool) ([]model.GatewaySession, error) {
	return s.sessions, s.err
}
func (s *stubAdminRegistry) ReleaseGatewaySession(context.Context, string, string, model.Group, time.Time) error {
	return nil
}

func TestAdminSessionsFilterEdgeCases(t *testing.T) {
	baseUTC := time.Date(2026, 12, 28, 8, 0, 0, 0, time.UTC)
	cst := time.FixedZone("CST", 8*3600)
	nowCST := func() time.Time { return baseUTC.Add(35 * time.Minute).In(cst) }

	// 负数 SessionIdle 回落 30m 默认值；非 UTC 时钟对比 UTC 时间戳；过滤零值 LastSeenAt，保留略超前的时钟回拨记录。
	reg := &stubAdminRegistry{
		sessions: []model.GatewaySession{
			{MachineID: "m1", SessionID: "s-future", Group: model.GroupGemini, LastSeenAt: baseUTC.Add(36 * time.Minute)},
			{MachineID: "m1", SessionID: "s-edge", Group: model.GroupGemini, LastSeenAt: baseUTC.Add(5 * time.Minute)},
			{MachineID: "m1", SessionID: "s-expired", Group: model.GroupGemini, LastSeenAt: baseUTC},
			{MachineID: "m1", SessionID: "s-zero", Group: model.GroupGemini},
		},
	}
	h := AdminHandler(AdminConfig{Registry: reg, SessionIdle: -time.Minute, Now: nowCST})
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/api/admin/sessions", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
	}
	var got []model.GatewaySession
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatalf("unmarshal: %v body=%s", err, rr.Body)
	}
	if len(got) != 2 || got[0].SessionID != "s-future" || got[1].SessionID != "s-edge" {
		t.Fatalf("边界过滤异常: got=%+v", got)
	}

	// Registry 返回 (nil, nil) 时仍应编码为 [] 而非 null。
	reg.sessions = nil
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/api/admin/sessions", nil))
	if rr.Code != http.StatusOK || strings.TrimSpace(rr.Body.String()) != "[]" {
		t.Fatalf("nil 切片应返回 []，got status=%d body=%q", rr.Code, rr.Body.String())
	}

	// Registry 出错时返回 500。
	reg.err = errors.New("db failed")
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/api/admin/sessions", nil))
	if rr.Code != http.StatusInternalServerError {
		t.Fatalf("数据库错误应返回 500，got status=%d body=%s", rr.Code, rr.Body)
	}
}

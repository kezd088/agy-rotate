package lease

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

type fakeRot struct {
	mu           sync.Mutex
	picks        int
	reports      int
	reportSwitch bool
	pickEmail    string
	pickErr      error
	onPick       func(context.Context, model.Group, []string) (model.Lease, error)
	pickGate     chan struct{}
	picked       chan struct{}
}

func (f *fakeRot) Pick(ctx context.Context, group model.Group, exclude []string) (model.Lease, error) {
	f.mu.Lock()
	f.picks++
	gate, picked := f.pickGate, f.picked
	onPick, pickEmail, pickErr := f.onPick, f.pickEmail, f.pickErr
	f.mu.Unlock()
	if picked != nil {
		picked <- struct{}{}
	}
	if gate != nil {
		<-gate
	}
	if onPick != nil {
		return onPick(ctx, group, exclude)
	}
	if pickErr != nil {
		return model.Lease{}, pickErr
	}
	if pickEmail == "" {
		pickEmail = "a@example.com"
	}
	return model.Lease{Email: pickEmail, AccessToken: "t", Project: "p"}, nil
}
func (f *fakeRot) Token(context.Context, string, bool) (string, error) { return "t", nil }
func (f *fakeRot) Report(context.Context, model.Attempt) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reports++
	return f.reportSwitch
}

type fakeAccounts struct {
	mu        sync.Mutex
	calls     int
	lastEmail string
	lastGroup model.Group
	fn        func(context.Context, string, model.Group) (model.Lease, error)
}

func (f *fakeAccounts) LeaseFor(ctx context.Context, email string, group model.Group) (model.Lease, error) {
	f.mu.Lock()
	f.calls++
	f.lastEmail = email
	f.lastGroup = group
	fn := f.fn
	f.mu.Unlock()
	if fn != nil {
		return fn(ctx, email, group)
	}
	return model.Lease{Email: email, AccessToken: "t", Project: "p"}, nil
}

type fakeSessionStore struct {
	mu       sync.Mutex
	upserts  []model.GatewaySession
	releases int
}

func (f *fakeSessionStore) GetGatewaySession(context.Context, string, string, model.Group) (model.GatewaySession, error) {
	return model.GatewaySession{}, model.ErrNotFound
}
func (f *fakeSessionStore) UpsertGatewaySession(_ context.Context, g model.GatewaySession) error {
	f.mu.Lock()
	f.upserts = append(f.upserts, g)
	f.mu.Unlock()
	return nil
}
func (f *fakeSessionStore) ReleaseGatewaySession(context.Context, string, string, model.Group, time.Time) error {
	f.mu.Lock()
	f.releases++
	f.mu.Unlock()
	return nil
}

func TestSchedulerPinsSession(t *testing.T) {
	base := &fakeRot{}
	accounts := &fakeAccounts{}
	st := &fakeSessionStore{}
	now := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)
	s, err := New(Config{Base: base, Accounts: accounts, Store: st, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if base.picks != 1 || accounts.calls != 1 {
		t.Fatalf("base picks=%d account calls=%d", base.picks, accounts.calls)
	}
	now = now.Add(time.Minute)
	s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 200})
	if got := st.upserts[len(st.upserts)-1]; got.RequestCount != 2 || !got.LastSeenAt.Equal(now) {
		t.Fatalf("Report 不应重复累加请求次数，got=%+v", got)
	}
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if accounts.calls != 2 {
		t.Fatalf("expected pinned account after success, calls=%d", accounts.calls)
	}
	if got := st.upserts[len(st.upserts)-1]; got.RequestCount != 3 {
		t.Fatalf("期望累计 3 次请求，got=%d", got.RequestCount)
	}
}

func TestSchedulerReleasesOnAccountFailure(t *testing.T) {
	base := &fakeRot{reportSwitch: true}
	accounts := &fakeAccounts{}
	st := &fakeSessionStore{}
	s, err := New(Config{Base: base, Accounts: accounts, Store: st, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	if _, err := s.Pick(ctx, model.Group3P, nil); err != nil {
		t.Fatal(err)
	}
	if !s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.Group3P, Status: 429}) {
		t.Fatal("expected Report to signal account switch")
	}
	if got := st.upserts[len(st.upserts)-1]; got.ReleasedAt.IsZero() {
		t.Fatalf("expected released session to be persisted, got=%+v", got)
	}
	if _, err := s.Pick(ctx, model.Group3P, nil); err != nil {
		t.Fatal(err)
	}
	if base.picks != 2 || accounts.calls != 0 {
		t.Fatalf("expected new pick via base after failure, base.picks=%d accounts.calls=%d", base.picks, accounts.calls)
	}
}

func TestSchedulerReportIgnoresReleasedSession(t *testing.T) {
	base := &fakeRot{}
	accounts := &fakeAccounts{}
	st := &fakeSessionStore{}
	s, err := New(Config{Base: base, Accounts: accounts, Store: st, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	s.Release("m", "s", model.GroupGemini)
	before := len(st.upserts)
	s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 200})
	if len(st.upserts) != before {
		t.Fatalf("已释放会话的 Report 不应写入新记录，got=%+v", st.upserts[len(st.upserts)-1])
	}
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if base.picks != 2 || accounts.calls != 0 {
		t.Fatalf("已释放会话不应被 Report 写回空条目，base.picks=%d accounts.calls=%d", base.picks, accounts.calls)
	}
}

func TestSchedulerConcurrentInitialPickPreservesCount(t *testing.T) {
	gate := make(chan struct{})
	picked := make(chan struct{}, 2)
	base := &fakeRot{pickGate: gate, picked: picked}
	accounts := &fakeAccounts{}
	s, err := New(Config{Base: base, Accounts: accounts, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
				t.Errorf("Pick failed: %v", err)
			}
		}()
	}
	<-picked
	<-picked
	close(gate)
	wg.Wait()

	s.mu.Lock()
	got := s.entries[key{machine: "m", session: "s", group: model.GroupGemini}]
	s.mu.Unlock()
	if got.requests != 2 {
		t.Fatalf("并发首次 Pick 应累计 2 次请求，got=%d", got.requests)
	}
}

// slowAccounts 在 LeaseFor 期间执行 during，模拟取令牌较慢时别的会话发来请求。
type slowAccounts struct {
	fakeAccounts
	during func()
}

func (f *slowAccounts) LeaseFor(ctx context.Context, email string, group model.Group) (model.Lease, error) {
	if during := f.during; during != nil {
		f.during = nil
		during()
	}
	return f.fakeAccounts.LeaseFor(ctx, email, group)
}

func TestSchedulerKeepsLeaseWhileFetchingToken(t *testing.T) {
	base := &fakeRot{}
	accounts := &slowAccounts{}
	now := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)
	s, err := New(Config{Base: base, Accounts: accounts, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	other := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "other"})
	pick := func(ctx context.Context) {
		t.Helper()
		if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
	}
	pick(ctx)
	now = now.Add(29 * time.Minute)
	accounts.during = func() {
		now = now.Add(2 * time.Minute)
		pick(other) // 触发过期清理
	}
	pick(ctx)
	pick(ctx)
	// 只有两个会话的首次请求走基础池，原会话的租约一直保留。
	if base.picks != 2 || accounts.calls != 2 {
		t.Fatalf("租约在取令牌期间丢失：base.picks=%d accounts.calls=%d", base.picks, accounts.calls)
	}
}

func TestSchedulerLeaseForPassesGroup(t *testing.T) {
	base := &fakeRot{}
	accounts := &fakeAccounts{}
	s, err := New(Config{Base: base, Accounts: accounts, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	for _, g := range []model.Group{model.GroupGemini, model.Group3P} {
		if _, err := s.Pick(ctx, g, nil); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Pick(ctx, g, nil); err != nil {
			t.Fatal(err)
		}
		if accounts.lastGroup != g {
			t.Fatalf("LeaseFor 未透传目标分组：want=%s got=%s", g, accounts.lastGroup)
		}
	}
}

func TestSchedulerCanceledContextPreservesLease(t *testing.T) {
	base := &fakeRot{pickEmail: "a@example.com"}
	accounts := &fakeAccounts{}
	st := &fakeSessionStore{}
	s, err := New(Config{Base: base, Accounts: accounts, Store: st, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	liveCtx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	k := key{machine: "m", session: "s", group: model.GroupGemini}

	if _, err := s.Pick(liveCtx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}

	// 1. 已取消 ctx 直接返回，不调用 LeaseFor/base.Pick，也不释放租约。
	preCanceled, preCancel := context.WithCancel(liveCtx)
	preCancel()
	if _, err := s.Pick(preCanceled, model.GroupGemini, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("已取消 ctx 应返回 context.Canceled，得到 %v", err)
	}
	if accounts.calls != 0 || base.picks != 1 || st.releases != 0 {
		t.Fatalf("已取消 ctx 不应触发调用或释放：calls=%d picks=%d releases=%d", accounts.calls, base.picks, st.releases)
	}

	// 2. LeaseFor 期间请求被取消（无论返回 ctx.Err()、其他错误还是 nil），都应直接返回取消错误并保留健康租约。
	for _, tc := range []struct {
		name string
		ret  func(context.Context) (model.Lease, error)
	}{
		{"ctx_err", func(ctx context.Context) (model.Lease, error) { return model.Lease{}, ctx.Err() }},
		{"unrelated_err", func(context.Context) (model.Lease, error) { return model.Lease{}, errors.New("temporary error") }},
		{"nil_err", func(context.Context) (model.Lease, error) {
			return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
		}},
	} {
		t.Run("lease_for_"+tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(liveCtx)
			accounts.fn = func(ctx context.Context, _ string, _ model.Group) (model.Lease, error) {
				cancel()
				return tc.ret(ctx)
			}
			if _, err := s.Pick(ctx, model.GroupGemini, nil); !errors.Is(err, context.Canceled) {
				t.Fatalf("LeaseFor 期间取消应返回 context.Canceled，得到 %v", err)
			}
			if base.picks != 1 || st.releases != 0 {
				t.Fatalf("取消不应释放租约或回退基础池：picks=%d releases=%d", base.picks, st.releases)
			}
		})
	}
	accounts.fn = nil
	if l, err := s.Pick(liveCtx, model.GroupGemini, nil); err != nil || l.Email != "a@example.com" {
		t.Fatalf("健康租约应保持有效，得到 %+v, %v", l, err)
	}
	if base.picks != 1 || accounts.calls != 4 {
		t.Fatalf("恢复后应继续复用原租约：picks=%d calls=%d", base.picks, accounts.calls)
	}

	// 3. 排除原账号进入回退路径：回退期间取消应返回 context.Canceled 且不改写或释放原租约。
	fbCancelCtx, fbCancel := context.WithCancel(liveCtx)
	base.onPick = func(context.Context, model.Group, []string) (model.Lease, error) {
		fbCancel()
		return model.Lease{Email: "b@example.com", AccessToken: "t", Project: "p"}, nil
	}
	if _, err := s.Pick(fbCancelCtx, model.GroupGemini, []string{"a@example.com"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("回退期间取消应返回 context.Canceled，得到 %v", err)
	}
	s.mu.Lock()
	gotEntry, ok := s.entries[k]
	s.mu.Unlock()
	if !ok || gotEntry.email != "a@example.com" || st.releases != 0 {
		t.Fatalf("回退取消不应改写或释放原租约：ok=%v entry=%+v releases=%d", ok, gotEntry, st.releases)
	}

	// 4. accounts == nil 的路径上，请求取消同样应保留租约且不重复调用 base.Pick。
	nilBase := &fakeRot{pickEmail: "a@example.com"}
	nilStore := &fakeSessionStore{}
	nilSched, err := New(Config{Base: nilBase, Store: nilStore, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := nilSched.Pick(liveCtx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	nilCtx, nilCancel := context.WithCancel(liveCtx)
	nilBase.onPick = func(context.Context, model.Group, []string) (model.Lease, error) {
		nilCancel()
		return model.Lease{}, errors.New("unrelated error")
	}
	if _, err := nilSched.Pick(nilCtx, model.GroupGemini, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("accounts == nil 取消应返回 context.Canceled，得到 %v", err)
	}
	if nilBase.picks != 2 || nilStore.releases != 0 {
		t.Fatalf("accounts == nil 取消不应释放租约或再次回退：picks=%d releases=%d", nilBase.picks, nilStore.releases)
	}
	nilSched.mu.Lock()
	gotEntry, ok = nilSched.entries[k]
	nilSched.mu.Unlock()
	if !ok || gotEntry.email != "a@example.com" {
		t.Fatalf("accounts == nil 取消应保留原租约：ok=%v entry=%+v", ok, gotEntry)
	}

	// 5. 直接委托基础池路径（无身份或空分组）上，调用期间 ctx 取消也应返回 context.Canceled。
	for _, tc := range []struct {
		name  string
		base  context.Context
		group model.Group
	}{
		{"no_identity", context.Background(), model.GroupGemini},
		{"empty_group", liveCtx, ""},
	} {
		t.Run("direct_"+tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(tc.base)
			base.onPick = func(context.Context, model.Group, []string) (model.Lease, error) {
				cancel()
				return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
			}
			if _, err := s.Pick(ctx, tc.group, nil); !errors.Is(err, context.Canceled) {
				t.Fatalf("直接委托期间取消应返回 context.Canceled，得到 %v", err)
			}
		})
	}
	base.onPick = nil
}

func TestSchedulerDelayedLeaseForFailurePreservesNewBinding(t *testing.T) {
	base := &fakeRot{pickEmail: "a@example.com", reportSwitch: true}
	accounts := &fakeAccounts{}
	st := &fakeSessionStore{}
	s, err := New(Config{Base: base, Accounts: accounts, Store: st, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	k := key{machine: "m", session: "s", group: model.GroupGemini}

	// 初始绑定到 a@example.com。
	if l, err := s.Pick(ctx, model.GroupGemini, nil); err != nil || l.Email != "a@example.com" {
		t.Fatalf("初始 Pick = %+v, %v", l, err)
	}

	// 模拟请求 1 调用 LeaseFor("a@example.com") 慢返回失败；期间请求 2 已切换并绑定到 b@example.com。
	inLeaseFor := make(chan struct{})
	finishOld := make(chan struct{})
	accounts.fn = func(_ context.Context, email string, _ model.Group) (model.Lease, error) {
		if email == "a@example.com" {
			close(inLeaseFor)
			<-finishOld
			return model.Lease{}, errors.New("cooldown")
		}
		return model.Lease{Email: email, AccessToken: "t", Project: "p"}, nil
	}

	oldErrCh := make(chan error, 1)
	go func() {
		_, err := s.Pick(ctx, model.GroupGemini, nil)
		oldErrCh <- err
	}()
	<-inLeaseFor

	// 请求 2 释放旧绑定并建立新绑定 b@example.com。
	if !s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 429}) {
		t.Fatal("Report 应触发换号")
	}
	base.mu.Lock()
	base.pickEmail = "b@example.com"
	base.mu.Unlock()
	if l, err := s.Pick(ctx, model.GroupGemini, nil); err != nil || l.Email != "b@example.com" {
		t.Fatalf("新绑定 Pick = %+v, %v", l, err)
	}

	// 让请求 1 回退到 base.Pick 时报错，纯粹观察 releaseKey 是否误删 b@example.com。
	base.mu.Lock()
	base.pickErr = model.ErrNoAccount
	base.mu.Unlock()
	close(finishOld)
	if err := <-oldErrCh; !errors.Is(err, model.ErrNoAccount) {
		t.Fatalf("期望旧请求回退得到 ErrNoAccount，得到 %v", err)
	}

	st.mu.Lock()
	releases := st.releases
	st.mu.Unlock()
	if releases != 0 {
		t.Fatalf("旧账号 LeaseFor 延迟失败不应持久化释放新绑定，releases=%d", releases)
	}
	s.mu.Lock()
	gotEntry, ok := s.entries[k]
	s.mu.Unlock()
	if !ok || gotEntry.email != "b@example.com" {
		t.Fatalf("新绑定 b@example.com 不应被误删：ok=%v entry=%+v", ok, gotEntry)
	}

	// 后续请求仍命中 b@example.com，无需重选。
	base.mu.Lock()
	base.pickErr = nil
	base.mu.Unlock()
	if l, err := s.Pick(ctx, model.GroupGemini, nil); err != nil || l.Email != "b@example.com" {
		t.Fatalf("后续请求应继续复用 b@example.com，得到 %+v, %v", l, err)
	}
	if accounts.lastEmail != "b@example.com" {
		t.Fatalf("期望 LeaseFor 命中 b@example.com，got=%s", accounts.lastEmail)
	}

	// 显式 Release 仍应无条件释放当前绑定。
	s.Release("m", "s", model.GroupGemini)
	st.mu.Lock()
	releases = st.releases
	st.mu.Unlock()
	if releases != 1 {
		t.Fatalf("显式 Release 应持久化释放一次，releases=%d", releases)
	}
	s.mu.Lock()
	_, ok = s.entries[k]
	s.mu.Unlock()
	if ok {
		t.Fatal("显式 Release 后租约应被清除")
	}
}

func TestSchedulerReleaseMachineClearsAllEntriesForMachine(t *testing.T) {
	base := &fakeRot{pickEmail: "a@example.com"}
	accounts := &fakeAccounts{}
	st := &fakeSessionStore{}
	s, err := New(Config{Base: base, Accounts: accounts, Store: st, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	m1s1 := WithIdentity(context.Background(), Identity{MachineID: "m1", SessionID: "s1"})
	m1s2 := WithIdentity(context.Background(), Identity{MachineID: "m1", SessionID: "s2"})
	m2s1 := WithIdentity(context.Background(), Identity{MachineID: "m2", SessionID: "s1"})

	for _, req := range []struct {
		ctx   context.Context
		group model.Group
	}{
		{m1s1, model.GroupGemini},
		{m1s1, model.Group3P},
		{m1s2, model.GroupGemini},
		{m2s1, model.GroupGemini},
	} {
		if _, err := s.Pick(req.ctx, req.group, nil); err != nil {
			t.Fatal(err)
		}
	}

	s.ReleaseMachine("")
	s.ReleaseMachine("m1")

	if st.releases != 0 {
		t.Fatalf("ReleaseMachine 不应调用 ReleaseGatewaySession，got=%d", st.releases)
	}
	s.mu.Lock()
	remaining := len(s.entries)
	_, m2Kept := s.entries[key{machine: "m2", session: "s1", group: model.GroupGemini}]
	s.mu.Unlock()
	if remaining != 1 || !m2Kept {
		t.Fatalf("期望仅保留 m2 的 1 条租约，got remaining=%d m2Kept=%v", remaining, m2Kept)
	}

	base.pickEmail = "b@example.com"
	// m2 仍复用原租约 a@example.com；m1 需要重新通过 base 选号得到 b@example.com。
	if l, err := s.Pick(m2s1, model.GroupGemini, nil); err != nil || l.Email != "a@example.com" {
		t.Fatalf("m2 应继续复用原账号，got=%+v err=%v", l, err)
	}
	if l, err := s.Pick(m1s1, model.GroupGemini, nil); err != nil || l.Email != "b@example.com" {
		t.Fatalf("m1 清理后应重新选号，got=%+v err=%v", l, err)
	}
	if accounts.calls != 1 || base.picks != 5 {
		t.Fatalf("accounts.calls=%d base.picks=%d，期望 1 和 5", accounts.calls, base.picks)
	}
}

type blockingSessionStore struct {
	mu       sync.Mutex
	sessions map[key]model.GatewaySession
	upserts  []model.GatewaySession
	releases int
	onUpsert func(model.GatewaySession)
}

func newBlockingSessionStore() *blockingSessionStore {
	return &blockingSessionStore{sessions: make(map[key]model.GatewaySession)}
}

func (s *blockingSessionStore) GetGatewaySession(_ context.Context, m, sid string, g model.Group) (model.GatewaySession, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.sessions[key{machine: m, session: sid, group: g}]
	if !ok {
		return model.GatewaySession{}, model.ErrNotFound
	}
	return v, nil
}

func (s *blockingSessionStore) UpsertGatewaySession(_ context.Context, g model.GatewaySession) error {
	s.mu.Lock()
	fn := s.onUpsert
	s.mu.Unlock()
	if fn != nil {
		fn(g)
	}
	s.mu.Lock()
	s.upserts = append(s.upserts, g)
	s.sessions[key{machine: g.MachineID, session: g.SessionID, group: g.Group}] = g
	s.mu.Unlock()
	return nil
}

func (s *blockingSessionStore) ReleaseGatewaySession(_ context.Context, m, sid string, g model.Group, at time.Time) error {
	k := key{machine: m, session: sid, group: g}
	s.mu.Lock()
	s.releases++
	if cur, ok := s.sessions[k]; ok {
		cur.ReleasedAt = at
		s.sessions[k] = cur
	}
	s.mu.Unlock()
	return nil
}

func waitUntil(t *testing.T, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("等待条件超时：%s", desc)
}

func waitEntered(t *testing.T, entered <-chan struct{}, done <-chan error, desc string) {
	t.Helper()
	select {
	case <-entered:
	case err := <-done:
		t.Fatalf("%s 提前退出：%v", desc, err)
	case <-time.After(5 * time.Second):
		t.Fatalf("等待超时：%s", desc)
	}
}

func blockNextUpsert(t *testing.T, st *blockingSessionStore, match func(model.GatewaySession) bool) (entered <-chan struct{}, unblock func()) {
	t.Helper()
	in := make(chan struct{})
	rel := make(chan struct{})
	unblock = sync.OnceFunc(func() { close(rel) })
	t.Cleanup(unblock)
	var once sync.Once
	st.mu.Lock()
	st.onUpsert = func(g model.GatewaySession) {
		if match(g) {
			once.Do(func() {
				close(in)
				<-rel
			})
		}
	}
	st.mu.Unlock()
	return in, unblock
}

func TestSchedulerOrderedPersistPreventsResurrectAndCountRollback(t *testing.T) {
	t.Run("release_wins_over_queued_and_inflight_upsert", func(t *testing.T) {
		st := newBlockingSessionStore()
		now := time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC)
		s, err := New(Config{Base: &fakeRot{pickEmail: "a@example.com"}, Accounts: &fakeAccounts{}, Store: st, Now: func() time.Time { return now }})
		if err != nil {
			t.Fatal(err)
		}
		ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
		k := key{machine: "m", session: "s", group: model.GroupGemini}

		inFirst, unblock := blockNextUpsert(t, st, func(g model.GatewaySession) bool { return g.RequestCount == 1 })
		firstDone := make(chan error, 1)
		go func() {
			_, err := s.Pick(ctx, model.GroupGemini, nil)
			firstDone <- err
		}()
		waitEntered(t, inFirst, firstDone, "first Pick")

		// 第一笔 Pick 写库期间，第二笔 Pick（计数升到 2 并在 persistMu 外排队）随后被 Release 取代。
		secondDone := make(chan error, 1)
		go func() {
			_, err := s.Pick(ctx, model.GroupGemini, nil)
			secondDone <- err
		}()
		waitUntil(t, "second pick updated memory to requests=2", func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			return s.entries[k].requests == 2
		})

		relDone := make(chan struct{})
		go func() {
			s.Release("m", "s", model.GroupGemini)
			close(relDone)
		}()
		waitUntil(t, "release removed in-memory entry", func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			_, ok := s.entries[k]
			return !ok
		})

		unblock()
		if err := <-firstDone; err != nil {
			t.Fatalf("first Pick failed: %v", err)
		}
		if err := <-secondDone; err != nil {
			t.Fatalf("second Pick failed: %v", err)
		}
		<-relDone

		got, err := st.GetGatewaySession(context.Background(), "m", "s", model.GroupGemini)
		if err != nil {
			t.Fatalf("GetGatewaySession: %v", err)
		}
		if got.ReleasedAt.IsZero() {
			t.Fatalf("已释放会话不应被旧 Pick 复活：got=%+v upserts=%+v", got, st.upserts)
		}
		if len(st.upserts) != 1 {
			t.Fatalf("被 Release 取代的旧 Pick 应跳过写库，期望 1 次 upsert，实际 %d: %+v", len(st.upserts), st.upserts)
		}
		s.mu.Lock()
		verLen := len(s.ver)
		s.mu.Unlock()
		if verLen != 0 {
			t.Fatalf("Release 持久化完成后应清理 ver，got len=%d", verLen)
		}
	})

	t.Run("request_count_never_rolls_back", func(t *testing.T) {
		st := newBlockingSessionStore()
		s, err := New(Config{Base: &fakeRot{pickEmail: "a@example.com"}, Accounts: &fakeAccounts{}, Store: st, Now: time.Now})
		if err != nil {
			t.Fatal(err)
		}
		ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
		k := key{machine: "m", session: "s", group: model.GroupGemini}

		inFirst, unblock := blockNextUpsert(t, st, func(g model.GatewaySession) bool { return g.RequestCount == 1 })
		done1 := make(chan error, 1)
		go func() {
			_, err := s.Pick(ctx, model.GroupGemini, nil)
			done1 <- err
		}()
		waitEntered(t, inFirst, done1, "first Pick")

		done2 := make(chan error, 1)
		go func() {
			_, err := s.Pick(ctx, model.GroupGemini, nil)
			done2 <- err
		}()
		waitUntil(t, "second pick updated memory to requests=2", func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			return s.entries[k].requests == 2
		})

		done3 := make(chan error, 1)
		go func() {
			_, err := s.Pick(ctx, model.GroupGemini, nil)
			done3 <- err
		}()
		waitUntil(t, "third pick updated memory to requests=3", func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			return s.entries[k].requests == 3
		})

		unblock()
		for i, ch := range []chan error{done1, done2, done3} {
			if err := <-ch; err != nil {
				t.Fatalf("pick %d failed: %v", i+1, err)
			}
		}

		got, err := st.GetGatewaySession(context.Background(), "m", "s", model.GroupGemini)
		if err != nil {
			t.Fatalf("GetGatewaySession: %v", err)
		}
		if got.RequestCount != 3 {
			t.Fatalf("请求计数不应回退：want=3 got=%d upserts=%+v", got.RequestCount, st.upserts)
		}
		if len(st.upserts) != 2 || st.upserts[0].RequestCount != 1 || st.upserts[1].RequestCount != 3 {
			t.Fatalf("期望精确写入序列 [1, 3]（跳过被取代的 2），got=%+v", st.upserts)
		}
	})

	t.Run("stale_switch_release_does_not_overwrite_new_binding", func(t *testing.T) {
		base := &fakeRot{pickEmail: "a@example.com", reportSwitch: true}
		st := newBlockingSessionStore()
		s, err := New(Config{Base: base, Accounts: &fakeAccounts{}, Store: st, Now: time.Now})
		if err != nil {
			t.Fatal(err)
		}
		ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
		k := key{machine: "m", session: "s", group: model.GroupGemini}

		// 先把账号 A 的请求计数推进到 2，验证切换到 B 后重新从 1 开始且不被旧换号覆盖。
		if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		inSecond, unblock := blockNextUpsert(t, st, func(g model.GatewaySession) bool { return g.Email == "a@example.com" && g.RequestCount == 2 })
		doneA := make(chan error, 1)
		go func() {
			_, err := s.Pick(ctx, model.GroupGemini, nil)
			doneA <- err
		}()
		waitEntered(t, inSecond, doneA, "second Pick A")

		repDone := make(chan bool, 1)
		go func() {
			repDone <- s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 429})
		}()
		waitUntil(t, "report removed old binding", func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			_, ok := s.entries[k]
			return !ok
		})

		base.mu.Lock()
		base.pickEmail = "b@example.com"
		base.mu.Unlock()
		doneB := make(chan error, 1)
		go func() {
			_, err := s.Pick(ctx, model.GroupGemini, nil)
			doneB <- err
		}()
		waitUntil(t, "new pick bound b@example.com", func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			return s.entries[k].email == "b@example.com"
		})

		unblock()
		if err := <-doneA; err != nil {
			t.Fatalf("pick A failed: %v", err)
		}
		if !<-repDone {
			t.Fatal("Report 应触发换号")
		}
		if err := <-doneB; err != nil {
			t.Fatalf("pick B failed: %v", err)
		}

		got, err := st.GetGatewaySession(context.Background(), "m", "s", model.GroupGemini)
		if err != nil {
			t.Fatalf("GetGatewaySession: %v", err)
		}
		if got.Email != "b@example.com" || got.RequestCount != 1 || !got.ReleasedAt.IsZero() {
			t.Fatalf("新租约应从 1 重新计数且不被旧换号覆盖：got=%+v upserts=%+v", got, st.upserts)
		}
	})

	t.Run("inflight_switch_release_does_not_drop_newer_binding", func(t *testing.T) {
		base := &fakeRot{pickEmail: "a@example.com", reportSwitch: true}
		st := newBlockingSessionStore()
		s, err := New(Config{Base: base, Accounts: &fakeAccounts{}, Store: st, Now: time.Now})
		if err != nil {
			t.Fatal(err)
		}
		ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
		k := key{machine: "m", session: "s", group: model.GroupGemini}

		if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}

		inRel, unblock := blockNextUpsert(t, st, func(g model.GatewaySession) bool { return !g.ReleasedAt.IsZero() })
		repDone := make(chan error, 1)
		go func() {
			s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 429})
			repDone <- nil
		}()
		waitEntered(t, inRel, repDone, "Report switch upsert")

		base.mu.Lock()
		base.pickEmail = "b@example.com"
		base.mu.Unlock()
		doneB := make(chan error, 1)
		go func() {
			_, err := s.Pick(ctx, model.GroupGemini, nil)
			doneB <- err
		}()
		waitUntil(t, "new pick bound b@example.com", func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			return s.entries[k].email == "b@example.com"
		})

		unblock()
		<-repDone
		if err := <-doneB; err != nil {
			t.Fatalf("pick B failed: %v", err)
		}

		got, err := st.GetGatewaySession(context.Background(), "m", "s", model.GroupGemini)
		if err != nil {
			t.Fatalf("GetGatewaySession: %v", err)
		}
		if got.Email != "b@example.com" || got.RequestCount != 1 || !got.ReleasedAt.IsZero() {
			t.Fatalf("在途换号释放完成后新绑定应正常落盘：got=%+v upserts=%+v", got, st.upserts)
		}
	})

	t.Run("release_machine_drains_inflight_and_cancels_queued_switch", func(t *testing.T) {
		base := &fakeRot{pickEmail: "a@example.com", reportSwitch: true}
		st := newBlockingSessionStore()
		s, err := New(Config{Base: base, Accounts: &fakeAccounts{}, Store: st, Now: time.Now})
		if err != nil {
			t.Fatal(err)
		}
		ctx1 := WithIdentity(context.Background(), Identity{MachineID: "m1", SessionID: "s1"})
		ctx2 := WithIdentity(context.Background(), Identity{MachineID: "m2", SessionID: "s2"})
		k1 := key{machine: "m1", session: "s1", group: model.GroupGemini}

		if _, err := s.Pick(ctx1, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		beforeUpserts := len(st.upserts)

		// 让 m2 的写库占住 persistMu，同时 m1 执行 Report(switch)（已删 entries[k1] 但保留 ver[k1] 并在 persistMu 外排队）。
		inM2, unblockM2 := blockNextUpsert(t, st, func(g model.GatewaySession) bool { return g.MachineID == "m2" })
		doneM2 := make(chan error, 1)
		go func() {
			_, err := s.Pick(ctx2, model.GroupGemini, nil)
			doneM2 <- err
		}()
		waitEntered(t, inM2, doneM2, "m2 Pick")

		repM1Done := make(chan struct{})
		go func() {
			s.Report(ctx1, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 429})
			close(repM1Done)
		}()
		waitUntil(t, "m1 report deleted entry while keeping ver", func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			_, hasEntry := s.entries[k1]
			return !hasEntry && s.ver[k1] != 0
		})

		// ReleaseMachine 应立即清理 m1 的 ver 并等待 persistMu 排空后才返回。
		relMachineDone := make(chan struct{})
		go func() {
			s.ReleaseMachine("m1")
			close(relMachineDone)
		}()
		waitUntil(t, "ReleaseMachine cleared queued m1 ver", func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			return s.ver[k1] == 0
		})
		select {
		case <-relMachineDone:
			t.Fatal("ReleaseMachine 应在排空 persistMu 前保持等待")
		case <-time.After(20 * time.Millisecond):
		}

		unblockM2()
		if err := <-doneM2; err != nil {
			t.Fatalf("m2 Pick failed: %v", err)
		}
		<-repM1Done
		<-relMachineDone

		// 排队的 m1 Report(switch) 已被取消，不得在 ReleaseMachine 后再写回 gateway_sessions。
		if len(st.upserts) != beforeUpserts+1 {
			t.Fatalf("仅 m2 应新增 1 次写库，排队中的 m1 换号应跳过：upserts=%+v", st.upserts)
		}
	})

	t.Run("last_seen_never_moves_backward_and_ver_cleans_up", func(t *testing.T) {
		var clkMu sync.Mutex
		now := time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC)
		getNow := func() time.Time {
			clkMu.Lock()
			defer clkMu.Unlock()
			return now
		}
		st := newBlockingSessionStore()
		accounts := &fakeAccounts{}
		s, err := New(Config{Base: &fakeRot{pickEmail: "a@example.com", reportSwitch: true}, Accounts: accounts, Store: st, Now: getNow})
		if err != nil {
			t.Fatal(err)
		}
		ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
		other := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "other"})

		if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}

		// 慢请求在 t0+1m 发起并卡在 LeaseFor；期间快请求在 t0+5m 完成。慢请求返回时不得把 LastSeenAt 倒退回 t0+1m。
		inSlow := make(chan struct{})
		relSlow := make(chan struct{})
		unblockSlow := sync.OnceFunc(func() { close(relSlow) })
		t.Cleanup(unblockSlow)
		var blocked atomic.Bool
		accounts.fn = func(ctx context.Context, email string, g model.Group) (model.Lease, error) {
			if blocked.CompareAndSwap(false, true) {
				close(inSlow)
				<-relSlow
			}
			return model.Lease{Email: email, AccessToken: "t", Project: "p"}, nil
		}

		clkMu.Lock()
		now = now.Add(time.Minute)
		clkMu.Unlock()
		slowDone := make(chan error, 1)
		go func() {
			_, err := s.Pick(ctx, model.GroupGemini, nil)
			slowDone <- err
		}()
		waitEntered(t, inSlow, slowDone, "slow LeaseFor")

		clkMu.Lock()
		now = now.Add(4 * time.Minute)
		wantLastSeen := now
		clkMu.Unlock()
		if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}

		unblockSlow()
		if err := <-slowDone; err != nil {
			t.Fatal(err)
		}
		got, err := st.GetGatewaySession(context.Background(), "m", "s", model.GroupGemini)
		if err != nil {
			t.Fatal(err)
		}
		if !got.LastSeenAt.Equal(wantLastSeen) {
			t.Fatalf("LastSeenAt 不得倒退：want=%v got=%v", wantLastSeen, got.LastSeenAt)
		}

		// Report(switch) 清理 ver；空闲过期后清理 ver；store == nil 不分配 ver。
		s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 429})
		s.mu.Lock()
		afterSwitch := len(s.ver)
		s.mu.Unlock()
		if afterSwitch != 0 {
			t.Fatalf("Report(switch) 完成后 ver 应清空，got=%d", afterSwitch)
		}

		if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		clkMu.Lock()
		now = now.Add(31 * time.Minute)
		clkMu.Unlock()
		if _, err := s.Pick(other, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		s.mu.Lock()
		_, leakedExpired := s.ver[key{machine: "m", session: "s", group: model.GroupGemini}]
		s.mu.Unlock()
		if leakedExpired {
			t.Fatal("空闲过期会话的 ver 应已清理")
		}

		noStore, err := New(Config{Base: &fakeRot{pickEmail: "a@example.com"}, Accounts: &fakeAccounts{}, Now: getNow})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := noStore.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		noStore.mu.Lock()
		noStoreVerLen := len(noStore.ver)
		noStore.mu.Unlock()
		if noStoreVerLen != 0 {
			t.Fatalf("store == nil 时不应写入 ver，got=%d", noStoreVerLen)
		}
	})

	t.Run("slow_base_pick_does_not_resurrect_released_or_regress_newer_binding", func(t *testing.T) {
		var clkMu sync.Mutex
		now := time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC)
		getNow := func() time.Time {
			clkMu.Lock()
			defer clkMu.Unlock()
			return now
		}

		// 1. 慢 Pick 在 base.Pick 阻塞期间另一笔 Pick 绑定并被手动 Release：慢 Pick 返回时不得复活已释放会话。
		st1 := newBlockingSessionStore()
		inSlow1, relSlow1 := make(chan struct{}), make(chan struct{})
		unblock1 := sync.OnceFunc(func() { close(relSlow1) })
		t.Cleanup(unblock1)
		var blocked1 atomic.Bool
		base1 := &fakeRot{
			onPick: func(context.Context, model.Group, []string) (model.Lease, error) {
				if blocked1.CompareAndSwap(false, true) {
					close(inSlow1)
					<-relSlow1
					return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
				}
				return model.Lease{Email: "b@example.com", AccessToken: "t", Project: "p"}, nil
			},
		}
		s1, err := New(Config{Base: base1, Accounts: &fakeAccounts{}, Store: st1, Now: getNow})
		if err != nil {
			t.Fatal(err)
		}
		ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
		k := key{machine: "m", session: "s", group: model.GroupGemini}

		slowDone1 := make(chan error, 1)
		go func() {
			_, err := s1.Pick(ctx, model.GroupGemini, nil)
			slowDone1 <- err
		}()
		waitEntered(t, inSlow1, slowDone1, "slow base.Pick before release")

		clkMu.Lock()
		now = now.Add(time.Minute)
		clkMu.Unlock()
		if _, err := s1.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		s1.Release("m", "s", model.GroupGemini)

		unblock1()
		if err := <-slowDone1; err != nil {
			t.Fatalf("slow Pick failed: %v", err)
		}
		got1, err := st1.GetGatewaySession(context.Background(), "m", "s", model.GroupGemini)
		if err != nil {
			t.Fatal(err)
		}
		if got1.ReleasedAt.IsZero() {
			t.Fatalf("慢 base.Pick 不得复活已释放会话：got=%+v", got1)
		}
		s1.mu.Lock()
		_, resurrected := s1.entries[k]
		s1.mu.Unlock()
		if resurrected {
			t.Fatal("慢 base.Pick 不得在内存中复活已释放租约")
		}

		// 2. 并发首次 Pick 返回不同账号且旧请求慢返回：不得覆盖较新绑定或回退 LastSeenAt。
		st2 := newBlockingSessionStore()
		inSlow2, relSlow2 := make(chan struct{}), make(chan struct{})
		unblock2 := sync.OnceFunc(func() { close(relSlow2) })
		t.Cleanup(unblock2)
		var blocked2 atomic.Bool
		base2 := &fakeRot{
			onPick: func(context.Context, model.Group, []string) (model.Lease, error) {
				if blocked2.CompareAndSwap(false, true) {
					close(inSlow2)
					<-relSlow2
					return model.Lease{Email: "old@example.com", AccessToken: "t", Project: "p"}, nil
				}
				return model.Lease{Email: "new@example.com", AccessToken: "t", Project: "p"}, nil
			},
		}
		s2, err := New(Config{Base: base2, Accounts: &fakeAccounts{}, Store: st2, Now: getNow})
		if err != nil {
			t.Fatal(err)
		}

		slowDone2 := make(chan error, 1)
		go func() {
			_, err := s2.Pick(ctx, model.GroupGemini, nil)
			slowDone2 <- err
		}()
		waitEntered(t, inSlow2, slowDone2, "slow base.Pick before newer binding")

		clkMu.Lock()
		now = now.Add(2 * time.Minute)
		newerTime := now
		clkMu.Unlock()
		if _, err := s2.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}

		unblock2()
		if err := <-slowDone2; err != nil {
			t.Fatalf("slow Pick 2 failed: %v", err)
		}
		got2, err := st2.GetGatewaySession(context.Background(), "m", "s", model.GroupGemini)
		if err != nil {
			t.Fatal(err)
		}
		if got2.Email != "new@example.com" || !got2.LastSeenAt.Equal(newerTime) {
			t.Fatalf("较旧的慢 Pick 不得覆盖较新账号或倒退 LastSeenAt：want=(new@example.com, %v) got=(%s, %v)",
				newerTime, got2.Email, got2.LastSeenAt)
		}

		// 3. Accounts == nil 路径：已有绑定 A 被较新请求续期后，慢请求返回的 B 不得条件释放 A 或回退 LastSeenAt。
		st3 := newBlockingSessionStore()
		inSlow3, relSlow3 := make(chan struct{}), make(chan struct{})
		unblock3 := sync.OnceFunc(func() { close(relSlow3) })
		t.Cleanup(unblock3)
		var call3 atomic.Int32
		base3 := &fakeRot{
			onPick: func(context.Context, model.Group, []string) (model.Lease, error) {
				switch call3.Add(1) {
				case 1:
					return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
				case 2:
					close(inSlow3)
					<-relSlow3
					return model.Lease{Email: "b@example.com", AccessToken: "t", Project: "p"}, nil
				default:
					return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
				}
			},
		}
		s3, err := New(Config{Base: base3, Store: st3, Now: getNow})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s3.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		clkMu.Lock()
		now = now.Add(time.Minute)
		clkMu.Unlock()
		slowDone3 := make(chan error, 1)
		go func() {
			_, err := s3.Pick(ctx, model.GroupGemini, nil)
			slowDone3 <- err
		}()
		waitEntered(t, inSlow3, slowDone3, "slow base.Pick with Accounts==nil")

		clkMu.Lock()
		now = now.Add(2 * time.Minute)
		wantTime3 := now
		clkMu.Unlock()
		if _, err := s3.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}

		unblock3()
		if err := <-slowDone3; err != nil {
			t.Fatalf("slow Pick 3 failed: %v", err)
		}
		got3, err := st3.GetGatewaySession(context.Background(), "m", "s", model.GroupGemini)
		if err != nil {
			t.Fatal(err)
		}
		if got3.Email != "a@example.com" || !got3.LastSeenAt.Equal(wantTime3) || !got3.ReleasedAt.IsZero() {
			t.Fatalf("Accounts==nil 下较旧慢 Pick 不得释放较新续期绑定 A：got=%+v wantLastSeen=%v", got3, wantTime3)
		}
	})
}

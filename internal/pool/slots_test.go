package pool

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/riba2534/agy-rotate/internal/lease"
	"github.com/riba2534/agy-rotate/internal/model"
)

// lockedLog 是可以边写边读的日志缓冲。
type lockedLog struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *lockedLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func manyAccts(n int) []model.Account {
	accs := make([]model.Account, n)
	for i := range accs {
		accs[i] = acct(fmt.Sprintf("u%03d@x", i), pro(1, 1))
	}
	return accs
}

func (e *env) acquire(t *testing.T, g model.Group, exclude ...string) (string, func()) {
	t.Helper()
	l, release, err := e.p.Acquire(context.Background(), g, exclude)
	if err != nil {
		t.Fatalf("Acquire(%q, %v): %v", g, exclude, err)
	}
	return l.Email, release
}

// checkIdle 确认全部槽位归零、没有残留的排队者。
func (e *env) checkIdle(t *testing.T) {
	t.Helper()
	e.p.mu.Lock()
	defer e.p.mu.Unlock()
	for email, l := range e.p.loads {
		if l.infer != 0 || l.other != 0 {
			t.Fatalf("%s 还占着槽：%+v", email, l)
		}
	}
	eq(t, "残留排队者", e.p.waiters.Len(), 0)
}

type acquired struct {
	email   string
	release func()
	err     error
}

func (e *env) goAcquire(ctx context.Context, g model.Group, exclude ...string) <-chan acquired {
	ch := make(chan acquired, 1)
	go func() {
		l, release, err := e.p.Acquire(ctx, g, exclude)
		ch <- acquired{l.Email, release, err}
	}()
	return ch
}

func mustBlock(t *testing.T, what string, ch <-chan acquired) {
	t.Helper()
	synctest.Wait()
	select {
	case r := <-ch:
		t.Fatalf("%s 应该在排队，得到 %+v", what, r)
	default:
	}
}

func TestAcquire500ConcurrentSpreads(t *testing.T) {
	for _, tc := range []struct{ requests, minAccounts int }{{500, 490}, {1000, 500}} {
		t.Run(fmt.Sprint(tc.requests), func(t *testing.T) {
			e := newEnv(t, manyAccts(500))
			got := make([]acquired, tc.requests)
			var wg sync.WaitGroup
			for i := range got {
				wg.Go(func() {
					l, release, err := e.p.Acquire(context.Background(), gem, nil)
					got[i] = acquired{l.Email, release, err}
				})
			}
			wg.Wait()
			per := map[string]int{}
			for _, r := range got {
				if r.err != nil {
					t.Fatal(r.err)
				}
				per[r.email]++
			}
			if len(per) < tc.minAccounts {
				t.Fatalf("只分布到 %d 个账号", len(per))
			}
			for email, n := range per {
				if n > defaultAccountMaxConcurrent {
					t.Fatalf("%s 承接 %d 个，超过上限", email, n)
				}
			}
			for _, r := range got {
				wg.Go(r.release)
			}
			wg.Wait()
			e.checkIdle(t)
		})
	}
}

// 请求数是总槽数的 4 倍时，任何时刻都不超上限，而且全部请求最终都能完成。
func TestAcquireNeverExceedsLimitUnderContention(t *testing.T) {
	e := newEnv(t, manyAccts(5))
	var mu sync.Mutex
	inflight := map[string]int{}
	var wg sync.WaitGroup
	for i := range 40 {
		wg.Go(func() {
			l, release, err := e.p.Acquire(context.Background(), model.Groups[i%2], nil)
			if err != nil {
				t.Error(err)
				return
			}
			mu.Lock()
			inflight[l.Email]++
			if n := inflight[l.Email]; n > defaultAccountMaxConcurrent {
				t.Errorf("%s 同时承接 %d 个", l.Email, n)
			}
			mu.Unlock()
			time.Sleep(time.Millisecond)
			mu.Lock()
			inflight[l.Email]--
			mu.Unlock()
			release()
			release() // 重复释放不能多退一个槽
		})
	}
	wg.Wait()
	e.checkIdle(t)
}

func TestAcquireWaitsForSlot(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
		_, r1 := e.acquire(t, gem)
		_, r2 := e.acquire(t, p3) // 两个分组合计

		third := e.goAcquire(context.Background(), gem)
		mustBlock(t, "第 3 个", third)
		ctx, cancel := context.WithCancel(context.Background())
		fourth := e.goAcquire(ctx, gem)
		mustBlock(t, "第 4 个", fourth)

		start := time.Now()
		r1()
		got := <-third
		if got.err != nil || got.email != "a@x" {
			t.Fatalf("释放后应拿到槽，得到 %+v", got)
		}
		eq(t, "交接耗时", time.Since(start), 0)
		mustBlock(t, "第 4 个", fourth)

		cancel()
		if r := <-fourth; !errors.Is(r.err, context.Canceled) || r.release != nil {
			t.Fatalf("取消后应返回 context.Canceled，得到 %+v", r)
		}
		got.release()
		r2()
		e.checkIdle(t)
	})
}

func TestAcquireNoAccountReturnsImmediately(t *testing.T) {
	disabled := acct("off@x", pro(1, 1))
	disabled.Enabled = false
	reauth := acct("reauth@x", pro(1, 1))
	reauth.Status = model.StatusReauthRequired
	cases := map[string][]model.Account{
		"空池":       nil,
		"额度用尽":     {acct("a@x", pro(0, 1))},
		"停用和需重新授权": {disabled, reauth},
		"额度用尽和停用":  {acct("a@x", pro(0, 1)), disabled},
	}
	for name, accs := range cases {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				e := newEnv(t, accs)
				start := time.Now()
				if _, _, err := e.p.Acquire(context.Background(), gem, nil); !errors.Is(err, model.ErrNoAccount) {
					t.Fatalf("应返回 ErrNoAccount，得到 %v", err)
				}
				eq(t, "等待时长", time.Since(start), 0)
			})
		})
	}
	t.Run("全部冷却或已失败", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			e := newEnv(t, manyAccts(3))
			for _, email := range []string{"u000@x", "u001@x"} {
				e.p.Report(context.Background(), model.Attempt{Email: email, Group: gem, Status: 429, Body: []byte(retryBody("90s"))})
			}
			// 剩下的 u002 满槽，但本次请求已经在它上面失败过：不能为它排队
			_, r1 := e.acquire(t, gem)
			_, r2 := e.acquire(t, gem)
			start := time.Now()
			if _, _, err := e.p.Acquire(context.Background(), gem, []string{"u002@x"}); !errors.Is(err, model.ErrNoAccount) {
				t.Fatalf("应返回 ErrNoAccount，得到 %v", err)
			}
			eq(t, "等待时长", time.Since(start), 0)
			r1()
			r2()
			e.checkIdle(t)
		})
	})
}

func TestAcquireWaiterSeesAccountChanges(t *testing.T) {
	var log *lockedLog
	setup := func(t *testing.T) (*env, func(), <-chan acquired) {
		b := acct("b@x", pro(1, 1))
		b.Enabled = false
		e := newEnv(t, []model.Account{acct("a@x", pro(1, 1)), b})
		log = &lockedLog{}
		e.p.log = slog.New(slog.NewJSONHandler(log, nil))
		_, r1 := e.acquire(t, gem)
		_, r2 := e.acquire(t, gem)
		ch := e.goAcquire(context.Background(), gem)
		mustBlock(t, "排队者", ch)
		return e, func() { r1(); r2(); e.checkIdle(t) }, ch
	}
	t.Run("新账号可用", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			e, done, ch := setup(t)
			start := time.Now()
			if err := e.p.SetEnabled(context.Background(), "b@x", true); err != nil {
				t.Fatal(err)
			}
			got := <-ch
			if got.err != nil || got.email != "b@x" || time.Since(start) > time.Second {
				t.Fatalf("应在 1 秒内拿到 b@x，得到 %+v，用时 %s", got, time.Since(start))
			}
			got.release()
			done()
		})
	})
	t.Run("可用账号全部消失", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			e, done, ch := setup(t)
			e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Status: 429, Body: []byte(retryBody("90s"))})
			if got := <-ch; !errors.Is(got.err, model.ErrNoAccount) {
				t.Fatalf("应返回 ErrNoAccount，得到 %+v", got)
			}
			done()
		})
	})
	t.Run("排队超过 5 秒只告警一次", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			e, done, ch := setup(t)
			time.Sleep(4500 * time.Millisecond)
			synctest.Wait()
			eq(t, "4.5 秒时的告警数", strings.Count(log.String(), "选号仍在排队"), 0)
			time.Sleep(10 * time.Second)
			synctest.Wait()
			eq(t, "告警数", strings.Count(log.String(), "选号仍在排队"), 1)
			if !strings.Contains(log.String(), `"group":"gemini","waited":`) {
				t.Fatalf("告警缺少分组或时长：%s", log.String())
			}
			e.p.SetEnabled(context.Background(), "b@x", true)
			(<-ch).release()
			done()
		})
	})
}

func TestAcquireOrder(t *testing.T) {
	old, recent := acct("old@x", pro(0.5, 1)), acct("mid@x", pro(0.5, 1))
	old.LastUsedAt, recent.LastUsedAt = t0.Add(-time.Hour), t0.Add(-time.Minute)
	e := newEnv(t, []model.Account{acct("low@x", pro(0.05, 1)), recent, old, acct("top@x", pro(0.9, 1))}, "current.gemini", "low@x")
	// 先看是否高于阈值，再看负载、剩余额度、最近使用时间；高于阈值的都满了才用低额度号
	for i, want := range []string{"top@x", "old@x", "mid@x", "top@x", "old@x", "mid@x", "low@x", "low@x"} {
		email, release := e.acquire(t, gem)
		eq(t, fmt.Sprintf("第 %d 个", i+1), email, want)
		defer release()
	}
	eq(t, "不改 current", e.st.setting("current.gemini"), "low@x")
	eq(t, "不写 switch 事件", len(e.st.eventsOf(model.EventSwitch)), 0)
}

func TestAcquireNonInferenceSpreadsWithoutLimit(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(0, 1)), acct("b@x", pro(1, 1)), acct("c@x", pro(1, 1))}, "current.gemini", "c@x")
	seen := map[string]int{}
	for range 6 { // 逐个用完就放，也要轮流分到不同账号
		email, release := e.acquire(t, "")
		seen[email]++
		release()
	}
	for _, email := range []string{"a@x", "b@x", "c@x"} {
		eq(t, email+" 次数", seen[email], 2)
	}
	for range 20 { // 不受推理并发上限约束，也不挤占推理槽
		_, release := e.acquire(t, "")
		defer release()
	}
	for range 4 {
		_, release := e.acquire(t, gem)
		defer release()
	}
}

func TestAcquireTokenFailureReleasesSlot(t *testing.T) {
	a, b := acct("a@x", pro(1, 1)), acct("b@x", pro(0.5, 1))
	a.AccessExpiry, b.AccessExpiry = t0, t0
	e := newEnv(t, []model.Account{a, b})
	e.api.set(func(f *fakeAPI) { f.refreshErr["a@x"] = errTemp })
	email, release := e.acquire(t, gem)
	eq(t, "跳过取令牌失败的号", email, "b@x")
	release()
	e.checkIdle(t)

	e.clk.Advance(56 * time.Minute)
	e.api.set(func(f *fakeAPI) { f.refreshErr["b@x"] = errTemp })
	if _, _, err := e.p.Acquire(context.Background(), gem, nil); !errors.Is(err, errTemp) || errors.Is(err, model.ErrNoAccount) {
		t.Fatalf("全部临时失败应返回包装后的错误，得到 %v", err)
	}
	e.checkIdle(t)
}

func TestAcquireForRespectsLimit(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	ctx := context.Background()
	var releases []func()
	for range defaultAccountMaxConcurrent {
		l, release, err := e.p.AcquireFor(ctx, "a@x", gem)
		if err != nil || l.Email != "a@x" || l.AccessToken == "" {
			t.Fatalf("AcquireFor = %+v, %v", l, err)
		}
		releases = append(releases, release)
	}
	s, err := e.p.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "看板 inflight", s.Accounts[0].Inflight, 2)
	eq(t, "看板 max_concurrent", s.Accounts[0].MaxConcurrent, 2)
	if _, _, err := e.p.AcquireFor(ctx, "a@x", gem); !errors.Is(err, model.ErrAccountBusy) {
		t.Fatalf("满槽应返回 ErrAccountBusy，得到 %v", err)
	}
	if _, err := e.p.LeaseFor(ctx, "a@x", gem); !errors.Is(err, model.ErrAccountBusy) {
		t.Fatalf("LeaseFor 满槽应返回 ErrAccountBusy，得到 %v", err)
	}
	for _, release := range releases {
		release()
	}
	if _, err := e.p.LeaseFor(ctx, "a@x", gem); err != nil {
		t.Fatal(err)
	}
	e.checkIdle(t)
}

func newSessions(t *testing.T, e *env) (*lease.Scheduler, func(session string) context.Context) {
	t.Helper()
	s, err := lease.New(lease.Config{Base: e.p, Accounts: e.p, Now: e.clk.Now})
	if err != nil {
		t.Fatal(err)
	}
	return s, func(session string) context.Context {
		return lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m", SessionID: session})
	}
}

func TestSchedulerAcquireOverflowKeepsBinding(t *testing.T) {
	e := newEnv(t, manyAccts(5))
	s, session := newSessions(t, e)
	acquire := func(name string, exclude ...string) (string, func()) {
		t.Helper()
		l, release, err := s.Acquire(session(name), gem, exclude)
		if err != nil {
			t.Fatal(err)
		}
		return l.Email, release
	}
	bound, r1 := acquire("s")
	same, r2 := acquire("s")
	eq(t, "同一会话复用绑定账号", same, bound)
	over, r3 := acquire("s")
	if over == bound {
		t.Fatal("绑定账号满槽时应溢流到别的账号")
	}
	r1()
	r2()
	r3()
	e.checkIdle(t)
	back, r4 := acquire("s")
	eq(t, "溢流后绑定不变", back, bound)
	r4()

	// 溢流账号失败不影响绑定；绑定账号失败才换绑
	s.Report(session("s"), model.Attempt{Email: over, Group: gem, Status: 429, Body: []byte(retryBody("90s"))})
	back, r5 := acquire("s", over)
	eq(t, "溢流账号失败后绑定不变", back, bound)
	r5()
	s.Report(session("s"), model.Attempt{Email: bound, Group: gem, Status: 429, Body: []byte(retryBody("90s"))})
	moved, r6 := acquire("s", bound)
	if moved == bound || moved == over {
		t.Fatalf("应换到健康账号，得到 %s", moved)
	}
	r6()
	again, r7 := acquire("s")
	eq(t, "换绑后保持", again, moved)
	r7()
	e.checkIdle(t)
}

func TestSchedulerAcquireSpreadsNewSessions(t *testing.T) {
	for _, hold := range []bool{true, false} {
		t.Run(fmt.Sprintf("hold=%v", hold), func(t *testing.T) {
			e := newEnv(t, manyAccts(50))
			s, session := newSessions(t, e)
			first := map[string]string{}
			used := map[string]bool{}
			for i := range 50 {
				name := fmt.Sprint("s", i)
				l, release, err := s.Acquire(session(name), gem, nil)
				if err != nil {
					t.Fatal(err)
				}
				first[name], used[l.Email] = l.Email, true
				if hold {
					defer release()
				} else {
					release()
				}
			}
			if len(used) < 20 {
				t.Fatalf("50 个新会话只分散到 %d 个账号", len(used))
			}
			for name, want := range first {
				l, release, err := s.Acquire(session(name), gem, nil)
				if err != nil {
					t.Fatal(err)
				}
				release()
				eq(t, name+" 再次请求", l.Email, want)
			}
		})
	}
}

// 新会话的头几个请求并发到达时会各自选号，只能留下一个绑定。
func TestSchedulerConcurrentFirstRequestsShareOneBinding(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		accs := manyAccts(5)
		for i := range accs {
			accs[i].AccessExpiry = t0 // 都卡在刷新令牌上，保证并发
		}
		e := newEnv(t, accs)
		gate := make(chan struct{})
		e.api.set(func(f *fakeAPI) { f.refreshGate = gate })
		s, session := newSessions(t, e)
		order := make(chan string, 3)
		for range 3 {
			go func() {
				l, release, err := s.Acquire(session("s"), gem, nil)
				if err != nil {
					t.Error(err)
				} else {
					release()
				}
				order <- l.Email
			}()
		}
		synctest.Wait()
		close(gate)
		got := map[string]bool{<-order: true, <-order: true, <-order: true}
		eq(t, "并发请求分到的账号数", len(got), 3)
		l1, r1, err1 := s.Acquire(session("s"), gem, nil)
		l2, r2, err2 := s.Acquire(session("s"), gem, nil)
		if err1 != nil || err2 != nil {
			t.Fatal(err1, err2)
		}
		eq(t, "之后固定在一个账号", l2.Email, l1.Email)
		r1()
		r2()
		e.checkIdle(t)
	})
}

func TestRefreshAllRunsInParallel(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		st, clk := newFakeStore(), &clock{t: t0}
		for _, a := range manyAccts(20) {
			a.Quota = nil
			st.accounts[a.Email] = a
		}
		var running, peak atomic.Int32
		api := &checkHookAPI{fakeAPI: newFakeAPI(clk)}
		api.onQuota = func(context.Context, string, string) (model.Quota, error) {
			n := running.Add(1)
			for old := peak.Load(); n > old && !peak.CompareAndSwap(old, n); old = peak.Load() {
			}
			time.Sleep(100 * time.Millisecond)
			running.Add(-1)
			return *pro(0.7, 1), nil
		}
		p := newHookPool(t, st, api, clk)
		p.gap = checkGap // 用真实间隔量耗时

		start := time.Now()
		if err := p.RefreshAll(context.Background()); err != nil {
			t.Fatal(err)
		}
		eq(t, "RefreshAll 立即返回", time.Since(start), 0)
		p.tasks.Wait()
		// 3 轮 × 100ms + 2 次间隔 × 200ms；串行要 2 秒以上
		eq(t, "总耗时", time.Since(start), 700*time.Millisecond)
		eq(t, "最大并发", peak.Load(), int32(defaultCheckConcurrency))
		for _, a := range manyAccts(20) {
			q := st.account(t, a.Email).Quota
			if rem, ok := q.Remaining(gem, t0); !ok || rem != 0.7 {
				t.Fatalf("%s 没有刷新成功：%+v", a.Email, q)
			}
		}

		// 两个批次同时跑也共用同一个并发上限；检查方式不同，不会被单飞合并
		peak.Store(0)
		var full []job
		for _, a := range manyAccts(20) {
			full = append(full, job{a.Email, checkFull})
		}
		p.RefreshAll(context.Background())
		p.runJobs(context.Background(), full)
		p.tasks.Wait()
		eq(t, "两个批次的最大并发", peak.Load(), int32(defaultCheckConcurrency))
	})
}

func TestAcquireRespectsPriority(t *testing.T) {
	slow := acct("slow@x", pro(1, 1))
	slow.Priority = 5
	first := acct("first@x", pro(0.5, 1))
	first.Priority = 1
	mid := acct("mid@x", pro(0.9, 1))
	mid.Priority = 2
	e := newEnv(t, []model.Account{slow, first, mid})
	// 优先级越小越先，即使剩余额度更少；同优先级才比在途数、余量。每个号各有 2 个槽
	var releases []func()
	defer func() {
		for _, release := range releases {
			release()
		}
	}()
	for i, want := range []string{"first@x", "first@x", "mid@x", "mid@x", "slow@x", "slow@x"} {
		email, release := e.acquire(t, gem)
		eq(t, fmt.Sprintf("第 %d 个", i+1), email, want)
		releases = append(releases, release)
	}
}

func TestAcquireRespectsPerAccountMaxConcurrency(t *testing.T) {
	limited := acct("limited@x", pro(1, 1))
	limited.MaxConcurrency = 1
	wide := acct("wide@x", pro(0.9, 1))
	e := newEnv(t, []model.Account{limited, wide})
	ctx := context.Background()
	// limited 优先级不变（0），但自己只许 1 个并发：占满后下一次必须换 wide
	l1, release1, err := e.p.AcquireFor(ctx, "limited@x", gem)
	if err != nil || l1.Email != "limited@x" {
		t.Fatalf("AcquireFor limited@x = %+v, %v", l1, err)
	}
	defer release1()
	if _, _, err := e.p.AcquireFor(ctx, "limited@x", gem); !errors.Is(err, model.ErrAccountBusy) {
		t.Fatalf("账号自己的上限是 1，第 2 个应返回 ErrAccountBusy，得到 %v", err)
	}
	email, release := e.acquire(t, gem)
	eq(t, "limited 满后换 wide", email, "wide@x")
	release()
	s, err := e.p.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	byEmail := map[string]model.AccountView{}
	for _, a := range s.Accounts {
		byEmail[a.Email] = a
	}
	eq(t, "limited 生效上限", byEmail["limited@x"].MaxConcurrent, 1)
	eq(t, "limited 自己的设置", byEmail["limited@x"].MaxConcurrency, 1)
	eq(t, "wide 用全局上限", byEmail["wide@x"].MaxConcurrent, defaultAccountMaxConcurrent)
	eq(t, "wide 没自己的设置", byEmail["wide@x"].MaxConcurrency, 0)
	eq(t, "limited 在途", byEmail["limited@x"].Inflight, 1)

	// 把上限改成 2 后能占 2 个并发槽
	if err := e.p.SetLimits(ctx, "limited@x", model.AccountLimits{Priority: 0, MaxConcurrency: 2, Weight: 1}); err != nil {
		t.Fatal(err)
	}
	l2, release2, err := e.p.AcquireFor(ctx, "limited@x", gem)
	if err != nil || l2.Email != "limited@x" {
		t.Fatalf("改上限后 AcquireFor = %+v, %v", l2, err)
	}
	defer release2()
	if _, _, err := e.p.AcquireFor(ctx, "limited@x", gem); !errors.Is(err, model.ErrAccountBusy) {
		t.Fatalf("上限 2 已占满应返回 ErrAccountBusy，得到 %v", err)
	}
}

func TestAcquireRespectsWeight(t *testing.T) {
	fat := acct("a@x", pro(1, 1))
	fat.MaxConcurrency = 10
	fat.Weight = 2
	thin := acct("b@x", pro(1, 1))
	thin.MaxConcurrency = 10
	thin.Weight = 1
	e := newEnv(t, []model.Account{fat, thin})
	var releases []func()
	defer func() {
		for _, release := range releases {
			release()
		}
	}()
	// 权重 2:1：a 在途 2 个时与 b 1 个一样空（并列时轮给更久没被选中的那个），a 拿 2/3 的请求
	want := []string{"a@x", "b@x", "a@x", "a@x", "b@x", "a@x", "a@x", "b@x"}
	for i, w := range want {
		email, release := e.acquire(t, gem)
		eq(t, fmt.Sprintf("第 %d 个", i+1), email, w)
		releases = append(releases, release)
	}
}

func TestAcquireRespectsLoadFactor(t *testing.T) {
	small := acct("a@x", pro(1, 1))
	small.MaxConcurrency = 10
	small.LoadFactor = 1
	big := acct("b@x", pro(1, 1))
	big.MaxConcurrency = 10
	big.LoadFactor = 4
	e := newEnv(t, []model.Account{small, big})
	var releases []func()
	defer func() {
		for _, release := range releases {
			release()
		}
	}()
	// 负载系数 1:4：b 在途 4 个才和 a 1 个一样满，一共 b 拿 4/5
	want := []string{"b@x", "b@x", "b@x", "a@x", "b@x", "b@x", "b@x", "b@x", "a@x", "b@x"}
	for i, w := range want {
		email, release := e.acquire(t, gem)
		eq(t, fmt.Sprintf("第 %d 个", i+1), email, w)
		releases = append(releases, release)
	}
	// 负载系数只影响谁更空，不放开硬上限
	hard := acct("c@x", pro(1, 1))
	hard.MaxConcurrency = 1
	hard.LoadFactor = 100
	e2 := newEnv(t, []model.Account{hard})
	if _, release := e2.acquire(t, gem); release == nil {
		t.Fatal("第 1 个应成功")
	} else {
		defer release()
	}
}

func TestRoutingOffSkipsAccount(t *testing.T) {
	ctx := context.Background()
	on := acct("a@x", pro(1, 1))
	off := acct("b@x", pro(1, 1))
	e := newEnv(t, []model.Account{on, off})
	// 关掉 b 的路由开关：只选 a
	if err := e.p.SetLimits(ctx, "b@x", model.AccountLimits{Weight: 1, RoutingOff: true}); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		email, release := e.acquire(t, gem)
		eq(t, "不参与路由的号不被选", email, "a@x")
		release()
	}
	if _, _, err := e.p.AcquireFor(ctx, "b@x", gem); !errors.Is(err, model.ErrNotFound) && !strings.Contains(err.Error(), "不参与路由") {
		t.Fatalf("指定不参与路由的号应报不可用：%v", err)
	}
	if _, err := e.p.LeaseFor(ctx, "b@x", gem); err == nil || !strings.Contains(err.Error(), "不参与路由") {
		t.Fatalf("LeaseFor 不参与路由的号应报不可用：%v", err)
	}
	if _, err := e.p.Pick(ctx, gem, nil); err != nil || e.st.account(t, "b@x").RoutingOff != true {
		t.Fatalf("Pick 不应选到不参与路由的号：%v", err)
	}
	// 只有一个号且它不参与路由：没有可用账号
	e2 := newEnv(t, []model.Account{acct("only@x", pro(1, 1))})
	if err := e2.p.SetLimits(ctx, "only@x", model.AccountLimits{Weight: 1, RoutingOff: true}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := e2.p.Acquire(ctx, gem, nil); !errors.Is(err, model.ErrNoAccount) {
		t.Fatalf("全不参与路由应返回 ErrNoAccount，得到 %v", err)
	}
	// 打开路由开关后恢复可选
	if err := e.p.SetLimits(ctx, "b@x", model.AccountLimits{Weight: 1}); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for range 4 {
		email, release := e.acquire(t, gem)
		seen[email] = true
		release()
	}
	if !seen["b@x"] {
		t.Fatal("打开路由开关后 b@x 应重新参与选号")
	}
}

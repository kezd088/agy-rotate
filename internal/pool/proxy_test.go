package pool

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/upstream"
)

const (
	proxyA = "http://user1:PWSECRET1@127.0.0.1:18081"
	proxyB = "http://user2:PWSECRET2@127.0.0.1:18082"
)

func proxyDownErr() error {
	return &upstream.ProxyError{Err: errors.New("连接上游代理：dial tcp 127.0.0.1:18081: connect: connection refused")}
}

func withProxy(a model.Account, p string) model.Account {
	a.ProxyURL = p
	return a
}

func allEvents(e *env) []model.Event {
	e.st.mu.Lock()
	defer e.st.mu.Unlock()
	return slices.Clone(e.st.events)
}

func noSecretInLogsAndEvents(t *testing.T, e *env, secrets ...string) {
	t.Helper()
	e.p.tasks.Wait()
	for _, s := range secrets {
		if strings.Contains(e.log.String(), s) {
			t.Fatalf("日志里出现了 %q", s)
		}
		for _, ev := range allEvents(e) {
			if strings.Contains(ev.Detail, s) {
				t.Fatalf("事件里出现了 %q：%q", s, ev.Detail)
			}
		}
	}
}

// 代理连不上时账号暂不参与轮换，不打失败次数、不改状态和启用开关；到间隔后后台自动重试，代理恢复后自动可用。
func TestProxyErrorBlocksThenAutoRecovers(t *testing.T) {
	a := withProxy(acct("a@x", pro(1, 1)), proxyA)
	a.AccessToken, a.AccessExpiry = "", time.Time{} // 过期，取令牌要刷新
	e := newEnv(t, []model.Account{a})
	e.api.set(func(f *fakeAPI) { f.refreshErr["a@x"] = proxyDownErr() })

	if _, err := e.p.Pick(context.Background(), gem, nil); !upstream.IsProxyError(err) {
		t.Fatalf("代理连不上应返回代理错误，得到 %v", err)
	}
	v := accountView(t, e, "a@x")
	if v.ProxyError == "" || v.Status != model.StatusActive || !v.Enabled {
		t.Fatalf("代理故障后的账号视图不对：%+v", v)
	}
	if v.Proxy != "http://127.0.0.1:18081" {
		t.Fatalf("看板代理应不含凭据：%q", v.Proxy)
	}
	errs := e.st.eventsOf(model.EventError)
	if len(errs) != 1 || !strings.Contains(errs[0].Detail, "a@x 代理连不上（http://127.0.0.1:18081）") {
		t.Fatalf("应记一条代理连不上事件：%+v", errs)
	}
	// 没到间隔不重试
	eq(t, "立刻 tick 的到期任务数", len(e.p.dueJobs(e.clk.Now())), 0)
	e.clk.Advance(2*time.Minute - time.Second)
	eq(t, "间隔前到期任务数", len(e.p.dueJobs(e.clk.Now())), 0)
	e.clk.Advance(time.Second)
	jobs := e.p.dueJobs(e.clk.Now())
	if len(jobs) != 1 || jobs[0].email != "a@x" || jobs[0].mode != checkQuota {
		t.Fatalf("到期任务不对：%+v", jobs)
	}
	// 代理没恢复：再 tick 一次，仍然连不上，状态和启用开关不变，不重复刷事件
	e.p.tick(context.Background())
	if v := accountView(t, e, "a@x"); v.ProxyError == "" || v.Status != model.StatusActive || !v.Enabled {
		t.Fatalf("代理仍未恢复时账号视图不对：%+v", v)
	}
	eq(t, "持续连不上的事件数", len(e.st.eventsOf(model.EventError)), 1)

	// 代理恢复：下一次后台检查通过，清除故障标记并记一条恢复事件
	e.api.set(func(f *fakeAPI) { delete(f.refreshErr, "a@x") })
	e.clk.Advance(2 * time.Minute)
	e.p.tick(context.Background())
	if v := accountView(t, e, "a@x"); v.ProxyError != "" || v.Status != model.StatusActive || !v.Enabled {
		t.Fatalf("恢复后账号视图不对：%+v", v)
	}
	eq(t, "恢复后选中", e.pick(t, gem), "a@x")
	evs := e.st.eventsOf(model.EventStatus)
	if len(evs) == 0 || !strings.Contains(evs[len(evs)-1].Detail, "a@x 代理已恢复（http://127.0.0.1:18081）") {
		t.Fatalf("应记一条代理恢复事件：%+v", evs)
	}
	noSecretInLogsAndEvents(t, e, "PWSECRET1", "user1")
}

// 代理连不上不算账号检查失败；Google 正常返回的错误照旧累计失败次数。
func TestProxyErrorInCheckDoesNotCountAsFailure(t *testing.T) {
	e := newEnv(t, []model.Account{withProxy(acct("a@x", pro(1, 1)), proxyA)})
	e.api.set(func(f *fakeAPI) { f.caErr["a@x"] = proxyDownErr() })
	for range 4 {
		if err := e.p.Recheck(context.Background(), "a@x"); !upstream.IsProxyError(err) {
			t.Fatalf("应返回代理错误：%v", err)
		}
	}
	if v := accountView(t, e, "a@x"); v.ProxyError == "" || v.Status != model.StatusActive || v.StatusDetail != "" {
		t.Fatalf("代理故障不应累计检查失败：%+v", v)
	}

	e2 := newEnv(t, []model.Account{withProxy(acct("a@x", pro(1, 1)), proxyA)})
	e2.api.set(func(f *fakeAPI) { f.caErr["a@x"] = &upstream.ProxyError{Err: errTemp} })
	for range maxCheckFailures {
		_ = e2.p.Recheck(context.Background(), "a@x")
	}
	if v := accountView(t, e2, "a@x"); v.Status != model.StatusActive {
		t.Fatalf("代理错误不计入 maxCheckFailures：%+v", v)
	}
	// Google 通了以后清掉故障标记
	e2.api.set(func(f *fakeAPI) { delete(f.caErr, "a@x") })
	if err := e2.p.Recheck(context.Background(), "a@x"); err != nil {
		t.Fatal(err)
	}
	if v := accountView(t, e2, "a@x"); v.ProxyError != "" || v.Status != model.StatusActive {
		t.Fatalf("检查成功后应清掉代理故障：%+v", v)
	}
	noSecretInLogsAndEvents(t, e2, "PWSECRET1", "user1")

	// 非代理错误照旧：连续 maxCheckFailures 次后变成 error
	e3 := newEnv(t, []model.Account{withProxy(acct("b@x", pro(1, 1)), proxyB)})
	e3.api.set(func(f *fakeAPI) { f.caErr["b@x"] = errTemp })
	for range maxCheckFailures {
		_ = e3.p.Recheck(context.Background(), "b@x")
	}
	if v := accountView(t, e3, "b@x"); v.Status != model.StatusError || v.ProxyError != "" {
		t.Fatalf("普通错误应照旧把账号标成 error：%+v", v)
	}
}

// 重登不带代理时保留原代理；一个出口只能给一个账号；改代理、清代理、删号、导入替换时关掉旧出口。
func TestProxySetImportReloginAndExitCloser(t *testing.T) {
	closed := []string{}
	a, b := withProxy(acct("a@x", pro(1, 1)), proxyA), acct("b@x", pro(1, 1))
	st := newFakeStore()
	for _, acc := range []model.Account{a, b} {
		st.accounts[acc.Email] = acc
	}
	clk := &clock{t: t0}
	e := openEnv(t, st, newFakeAPI(clk), clk)
	e.p.cfg.ExitCloser = func(p string) { closed = append(closed, p) }
	ctx := context.Background()

	// 重登不带代理：保留
	tok := model.OAuthToken{Email: "a@x", RefreshToken: rtPrefix + "a@x", AccessToken: atPrefix + "a@x#0", Expiry: t0.Add(time.Hour)}
	if _, err := e.p.AddAccount(ctx, tok, "新备注", ""); err != nil {
		t.Fatal(err)
	}
	if got := e.st.account(t, "a@x").ProxyURL; got != proxyA {
		t.Fatalf("重登不带代理后原代理被清掉了：%q", got)
	}
	// b@x 绑定 proxyB 后，a@x 重登想用同一出口（换协议和凭据也算）：ErrInvalid，原代理不动
	if err := e.p.SetProxy(ctx, "b@x", proxyB); err != nil {
		t.Fatal(err)
	}
	if _, err := e.p.AddAccount(ctx, tok, "", "https://other:x@127.0.0.1:18082"); !errors.Is(err, model.ErrInvalid) {
		t.Fatalf("出口被 b@x 占用时应返回 ErrInvalid：%v", err)
	}
	if got := e.st.account(t, "a@x").ProxyURL; got != proxyA {
		t.Fatalf("冲突时不应改动原代理：%q", got)
	}
	if len(closed) != 0 {
		t.Fatalf("冲突不应关任何出口：%v", closed)
	}
	// b@x 换代理：关掉旧出口
	if err := e.p.SetProxy(ctx, "b@x", "http://127.0.0.1:18083"); err != nil {
		t.Fatal(err)
	}
	// a@x 换代理：关掉旧出口
	if err := e.p.SetProxy(ctx, "a@x", "http://127.0.0.1:18084"); err != nil {
		t.Fatal(err)
	}
	// 同值再设一次：不关、不记事件
	n := len(allEvents(e))
	if err := e.p.SetProxy(ctx, "a@x", "http://127.0.0.1:18084"); err != nil {
		t.Fatal(err)
	}
	if len(allEvents(e)) != n {
		t.Fatalf("同值不应记事件")
	}
	// 清代理：关掉旧出口
	if err := e.p.SetProxy(ctx, "a@x", ""); err != nil {
		t.Fatal(err)
	}
	if got := e.st.account(t, "a@x").ProxyURL; got != "" {
		t.Fatalf("清代理失败：%q", got)
	}
	// 删号：关掉该号的出口
	if err := e.p.RemoveAccount(ctx, "b@x"); err != nil {
		t.Fatal(err)
	}
	wantClosed := []string{proxyB, proxyA, "http://127.0.0.1:18084", "http://127.0.0.1:18083"}
	if !slices.Equal(closed, wantClosed) {
		t.Fatalf("关闭的出口顺序不对：%v，期望 %v", closed, wantClosed)
	}

	// 格式不对
	if err := e.p.SetProxy(ctx, "a@x", "socks5://127.0.0.1:1"); !errors.Is(err, model.ErrInvalid) {
		t.Fatalf("SetProxy 格式不对应返回 ErrInvalid：%v", err)
	}
	// 一个出口只能绑定一个账号（忽略协议和账号密码）：b@x 已删，先把出口占回来再测
	if err := e.p.SetProxy(ctx, "a@x", "http://127.0.0.1:18083"); err != nil {
		t.Fatal(err)
	}
	if _, err := e.p.Import(ctx, []model.ImportItem{{Email: "b@x", RefreshToken: rtPrefix + "b@x", ProxyURL: "https://u:different@127.0.0.1:18083"}}); !errors.Is(err, model.ErrInvalid) {
		t.Fatalf("同出口不同凭据也算占用：%v", err)
	}
	// 导入换成别的代理：关旧出口
	if err := e.p.SetProxy(ctx, "a@x", proxyA); err != nil {
		t.Fatal(err)
	}
	if _, err := e.p.Import(ctx, []model.ImportItem{{Email: "a@x", RefreshToken: rtPrefix + "a@x", ProxyURL: "http://u3:p3@127.0.0.1:18085"}}); err != nil {
		t.Fatal(err)
	}
	e.p.tasks.Wait()
	if got := e.st.account(t, "a@x").ProxyURL; got != "http://u3:p3@127.0.0.1:18085" {
		t.Fatalf("导入没换代理：%q", got)
	}
	if got := closed[len(closed)-1]; got != proxyA {
		t.Fatalf("导入换代理后应关旧出口：%s", got)
	}
	noSecretInLogsAndEvents(t, e, "PWSECRET1", "PWSECRET2", "user1", "user2", "p3", "different")
}

// 导入：格式不对整批 400 且不发网络请求；同一出口不能给两个账号；重导不带代理保留原值。
func TestImportProxyValidation(t *testing.T) {
	a := withProxy(acct("a@x", pro(1, 1)), proxyA)
	e := newEnv(t, []model.Account{a})

	if _, err := e.p.Import(context.Background(), []model.ImportItem{{Email: "n@x", RefreshToken: rtPrefix + "n@x", ProxyURL: "bad"}}); !errors.Is(err, model.ErrInvalid) {
		t.Fatalf("格式不对应返回 ErrInvalid：%v", err)
	}
	if e.api.loadCount("n@x") != 0 {
		t.Fatalf("格式不对时不应发任何网络请求")
	}

	// 两个新账号用同一个出口（只差协议和凭据）：整批拒绝
	_, err := e.p.Import(context.Background(), []model.ImportItem{
		{Email: "n1@x", RefreshToken: rtPrefix + "n1@x", ProxyURL: "http://u1:p1@127.0.0.1:19001"},
		{Email: "n2@x", RefreshToken: rtPrefix + "n2@x", ProxyURL: "https://u2:p2@127.0.0.1:19001"},
	})
	if !errors.Is(err, model.ErrInvalid) || !strings.Contains(err.Error(), "127.0.0.1:19001") || strings.Contains(err.Error(), "u1") || strings.Contains(err.Error(), "u2") {
		t.Fatalf("同出口应返回 ErrInvalid 且不含凭据：%v", err)
	}
	if _, ok := e.st.accounts["n1@x"]; ok {
		t.Fatalf("冲突时整批不应生效")
	}

	// 正常导入带代理；重新导入不带代理保留
	res, err := e.p.Import(context.Background(), []model.ImportItem{
		{Email: "n1@x", RefreshToken: rtPrefix + "n1@x", Note: "N1", ProxyURL: "http://u1:p1@127.0.0.1:19001"},
	})
	if err != nil || res.Added != 1 {
		t.Fatalf("导入失败：%+v %v", res, err)
	}
	e.p.tasks.Wait()
	if got := e.st.accounts["n1@x"].ProxyURL; got != "http://u1:p1@127.0.0.1:19001" {
		t.Fatalf("导入没有保存代理：%q", got)
	}
	if _, err := e.p.Import(context.Background(), []model.ImportItem{
		{Email: "n1@x", RefreshToken: rtPrefix + "n1@x", Note: "N1 改名"},
	}); err != nil {
		t.Fatal(err)
	}
	e.p.tasks.Wait()
	if got := e.st.accounts["n1@x"].ProxyURL; got != "http://u1:p1@127.0.0.1:19001" {
		t.Fatalf("重新导入不带代理应保留原代理：%q", got)
	}
	noSecretInLogsAndEvents(t, e, "PWSECRET1", "user1", "u1", "p1")
}

func accountView(t *testing.T, e *env, email string) model.AccountView {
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

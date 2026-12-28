package pool

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

func TestRecheckRestoresActive(t *testing.T) {
	a := acct("a@x", nil)
	a.Status, a.StatusDetail, a.ValidationURL = model.StatusValidationRequired, "旧说明", "https://accounts.google.com/verify"
	e := newEnv(t, []model.Account{a})
	e.clk.Advance(time.Minute)
	if err := e.p.Recheck(context.Background(), "a@x"); err != nil {
		t.Fatal(err)
	}
	got := e.st.account(t, "a@x")
	eq(t, "状态", got.Status, model.StatusActive)
	eq(t, "状态说明", got.StatusDetail, "")
	eq(t, "验证链接", got.ValidationURL, "")
	eq(t, "TierName", got.TierName, "Gemini Code Assist Pro")
	eq(t, "CheckedAt", got.CheckedAt, t0.Add(time.Minute))
	if got.Quota == nil || len(got.Quota.Groups) != 2 {
		t.Fatalf("额度 %+v", got.Quota)
	}
	eq(t, "status 事件", e.lastDetail(model.EventStatus), "a@x 状态变为「正常」")
}

func TestRecheckValidationRequired(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	url := "https://accounts.google.com/signin/continue?x=1"
	e.api.set(func(f *fakeAPI) { f.ca["a@x"] = model.CodeAssist{Project: project, ValidationURL: url} })
	if err := e.p.Recheck(context.Background(), "a@x"); err != nil {
		t.Fatal(err)
	}
	got := e.st.account(t, "a@x")
	eq(t, "状态", got.Status, model.StatusValidationRequired)
	eq(t, "验证链接", got.ValidationURL, url)
	eq(t, "不再查额度", e.api.quotaCount("a@x"), 0)
	eq(t, "status 事件数", len(e.st.eventsOf(model.EventStatus)), 1)
}

func TestRecheckAccountErrorChangesStatus(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	e.api.set(func(f *fakeAPI) {
		f.caErr["a@x"] = &model.APIError{
			Op:      "loadCodeAssist",
			Status:  403,
			Reason:  "TOS_VIOLATION",
			Message: "This service has been disabled in this account for violation of Terms of Service.",
			Body:    `{"raw":"hidden-tos-body"}`,
		}
	})
	if err := e.p.Recheck(context.Background(), "a@x"); err == nil {
		t.Fatal("应返回错误")
	}
	got := e.st.account(t, "a@x")
	eq(t, "状态", got.Status, model.StatusTOSSuspended)
	eq(t, "保留结构化说明且不泄露 Body", got.StatusDetail, "loadCodeAssist: HTTP 403 TOS_VIOLATION This service has been disabled in this account for violation of Terms of Service.")
}

func TestCheckTemporaryErrorsNeedThreeFailures(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	ctx := context.Background()
	e.api.set(func(f *fakeAPI) { f.quotaErr["a@x"] = errTemp })
	for i := 1; i <= 2; i++ {
		if err := e.p.RefreshQuota(ctx, "a@x"); err == nil {
			t.Fatal("应返回错误")
		}
		got := e.st.account(t, "a@x")
		eq(t, "前两次状态不变", got.Status, model.StatusActive)
		eq(t, "状态说明", got.StatusDetail, "上次检查失败："+errTemp.Error())
	}
	e.p.RefreshQuota(ctx, "a@x")
	eq(t, "第三次改为 error", e.st.account(t, "a@x").Status, model.StatusError)
	if d := e.lastDetail(model.EventStatus); !strings.HasPrefix(d, "a@x 状态变为「检查出错」：连续 3 次检查失败") {
		t.Fatalf("status 事件：%s", d)
	}

	e.api.set(func(f *fakeAPI) { delete(f.quotaErr, "a@x") })
	if err := e.p.RefreshQuota(ctx, "a@x"); err != nil {
		t.Fatal(err)
	}
	got := e.st.account(t, "a@x")
	eq(t, "恢复", got.Status, model.StatusActive)
	eq(t, "清空说明", got.StatusDetail, "")

	// 成功后计数清零：再失败一次不会变 error
	e.api.set(func(f *fakeAPI) { f.quotaErr["a@x"] = errTemp })
	e.p.RefreshQuota(ctx, "a@x")
	eq(t, "计数已清零", e.st.account(t, "a@x").Status, model.StatusActive)
}

func TestRefreshQuotaLoadsCodeAssistOnlyWhenNeeded(t *testing.T) {
	noProject := acct("new@x", nil)
	noProject.Project = ""
	val := acct("val@x", pro(1, 1))
	val.Status = model.StatusValidationRequired
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1)), noProject, val})
	e.api.set(func(f *fakeAPI) {
		f.ca["val@x"] = model.CodeAssist{Project: project, ValidationURL: "https://accounts.google.com/verify"}
	})
	ctx := context.Background()
	for _, email := range []string{"a@x", "new@x", "val@x"} {
		if err := e.p.RefreshQuota(ctx, email); err != nil {
			t.Fatalf("%s: %v", email, err)
		}
	}
	eq(t, "已有 project 的 active 号不调 loadCodeAssist", e.api.loadCount("a@x"), 0)
	eq(t, "没有 project 时调用", e.api.loadCount("new@x"), 1)
	eq(t, "补上 project", e.st.account(t, "new@x").Project, project)
	eq(t, "非 active 号等同 Recheck", e.api.loadCount("val@x"), 1)
	eq(t, "额度接口能通也不改回 active", e.st.account(t, "val@x").Status, model.StatusValidationRequired)
}

func TestRecheckReauthForcesTokenRefresh(t *testing.T) {
	a := acct("a@x", pro(1, 1))
	a.Status = model.StatusReauthRequired
	e := newEnv(t, []model.Account{a})
	if err := e.p.Recheck(context.Background(), "a@x"); err != nil {
		t.Fatal(err)
	}
	eq(t, "强制刷新", e.api.refreshCount("a@x"), 1)
	eq(t, "状态", e.st.account(t, "a@x").Status, model.StatusActive)

	e.api.set(func(f *fakeAPI) { f.refreshErr["a@x"] = invalidGrant() })
	e.p.setStatus("a@x", model.StatusReauthRequired, "", nil, anyVer)
	e.p.Recheck(context.Background(), "a@x")
	eq(t, "refresh_token 仍失效", e.st.account(t, "a@x").Status, model.StatusReauthRequired)
}

func TestRefreshAll(t *testing.T) {
	off := acct("off@x", pro(1, 1))
	off.Enabled = false
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1)), acct("b@x", pro(1, 1)), off})
	if err := e.p.RefreshAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	e.p.tasks.Wait()
	eq(t, "a", e.api.quotaCount("a@x"), 1)
	eq(t, "b", e.api.quotaCount("b@x"), 1)
	eq(t, "禁用的号不刷新", e.api.quotaCount("off@x"), 0)
}

func TestTick(t *testing.T) {
	stale := acct("stale@x", pro(1, 1))
	stale.CheckedAt = t0.Add(-31 * time.Minute)
	reset := acct("reset@x", pro(0, 1))
	reset.Quota.Groups[0].Buckets[0].ResetTime = t0.Add(-time.Minute)
	reset.CheckedAt = t0.Add(-10 * time.Minute)
	val := acct("val@x", nil)
	val.Status, val.CheckedAt = model.StatusValidationRequired, t0.Add(-7*time.Hour)
	valRecent := acct("val2@x", nil)
	valRecent.Status, valRecent.CheckedAt = model.StatusValidationRequired, t0.Add(-time.Hour)
	tos := acct("tos@x", nil)
	tos.Status, tos.CheckedAt = model.StatusTOSSuspended, t0.Add(-7*time.Hour)
	off := acct("off@x", nil)
	off.Enabled, off.CheckedAt = false, t0.Add(-7*time.Hour)
	e := newEnv(t, []model.Account{stale, reset, val, valRecent, tos, off, acct("fresh@x", pro(1, 1))})
	ctx := context.Background()
	e.st.PutCooldown(ctx, model.Cooldown{Email: "fresh@x", Group: gem, Until: t0.Add(-time.Second)})
	e.st.PutCooldown(ctx, model.Cooldown{Email: "fresh@x", Group: p3, Until: t0.Add(time.Hour)})
	e = openEnv(t, e.st, e.api, e.clk) // 重新加载冷却

	e.p.tick(ctx)
	for email, want := range map[string]int{"stale@x": 1, "reset@x": 1, "val@x": 1, "val2@x": 0, "tos@x": 0, "off@x": 0, "fresh@x": 0} {
		eq(t, email+" 查额度次数", e.api.quotaCount(email), want)
	}
	eq(t, "validation_required 做 Recheck", e.api.loadCount("val@x"), 1)
	eq(t, "active 号只刷新额度", e.api.loadCount("stale@x"), 0)
	if _, ok := e.st.cooldown("fresh@x", gem); ok {
		t.Fatal("过期冷却应删除")
	}
	if _, ok := e.st.cooldown("fresh@x", p3); !ok {
		t.Fatal("未过期冷却应保留")
	}
	eq(t, "Prune 次数", len(e.st.prunes), 1)
	eq(t, "Prune 时间", e.st.prunes[0], t0.Add(-14*24*time.Hour))

	e.clk.Advance(time.Minute)
	e.p.tick(ctx)
	eq(t, "刚刷新过不再刷新", e.api.quotaCount("stale@x"), 1)
	eq(t, "重置后已刷新过", e.api.quotaCount("reset@x"), 1)
	eq(t, "一天内不再 Prune", len(e.st.prunes), 1)

	e.clk.Advance(30 * time.Minute)
	e.p.tick(ctx)
	eq(t, "超过 QuotaInterval 再刷新", e.api.quotaCount("stale@x"), 2)
}

func TestRunStopsBackgroundTasks(t *testing.T) {
	stale := acct("a@x", pro(1, 1))
	stale.CheckedAt = time.Time{}
	e := newEnv(t, []model.Account{stale})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		e.p.Run(ctx)
		close(done)
	}()
	if !eventually(5*time.Second, func() bool { return e.api.quotaCount("a@x") == 1 }) {
		t.Fatal("Run 启动后应立即刷新到期账号")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run 没有退出")
	}
	// Run 退出后不再启动后台任务
	e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Status: 429, Body: []byte(`{}`)})
	e.p.tasks.Wait()
	eq(t, "退出后不再查额度", e.api.quotaCount("a@x"), 1)
}

func TestTOSSuspendedOnlyRestoredExplicitly(t *testing.T) {
	tos := acct("tos@x", pro(1, 1))
	tos.Status, tos.CheckedAt = model.StatusTOSSuspended, t0.Add(-7*time.Hour)
	e := newEnv(t, []model.Account{tos})
	ctx := context.Background()

	if err := e.p.RefreshQuota(ctx, "tos@x"); !errors.Is(err, model.ErrInvalid) || !strings.Contains(err.Error(), "重新检查") {
		t.Fatalf("刷新额度应返回 ErrInvalid 提示，得到 %v", err)
	}
	e.p.RefreshAll(ctx)
	e.p.tasks.Wait()
	if strings.Contains(e.log.String(), "检查账号失败") {
		t.Fatalf("RefreshAll 应静默跳过：%s", e.log.String())
	}
	if _, err := e.p.Import(ctx, []model.ImportItem{{Email: "tos@x", RefreshToken: rtPrefix + "tos@x"}}); err != nil {
		t.Fatal(err)
	}
	e.p.tasks.Wait()
	e.p.tick(ctx)
	eq(t, "自动流程不恢复", e.st.account(t, "tos@x").Status, model.StatusTOSSuspended)
	eq(t, "也不查额度", e.api.quotaCount("tos@x"), 0)

	if err := e.p.Recheck(ctx, "tos@x"); err != nil {
		t.Fatal(err)
	}
	eq(t, "显式 Recheck 恢复", e.st.account(t, "tos@x").Status, model.StatusActive)

	e.p.setStatus("tos@x", model.StatusTOSSuspended, "", nil, anyVer)
	tok := model.OAuthToken{Email: "tos@x", RefreshToken: rtPrefix + "tos@x", AccessToken: atPrefix + "tos@x#0", Expiry: t0.Add(time.Hour)}
	if _, err := e.p.AddAccount(ctx, tok, ""); err != nil {
		t.Fatal(err)
	}
	eq(t, "重新授权恢复", e.st.account(t, "tos@x").Status, model.StatusActive)
}

func TestCheckDoesNotOverwriteConcurrentStatusChange(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	gate := make(chan struct{})
	q := pro(0.7, 1)
	e.api.set(func(f *fakeAPI) { f.quotaGate, f.quota["a@x"] = gate, q })
	done := make(chan error)
	go func() { done <- e.p.RefreshQuota(context.Background(), "a@x") }()
	if !eventually(5*time.Second, func() bool { return e.api.quotaCount("a@x") == 1 }) {
		t.Fatal("检查没有开始")
	}
	body := `{"error":{"code":403,"details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"VALIDATION_REQUIRED"}]}}`
	e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Method: "streamGenerateContent", Status: 403, Body: []byte(body)})
	close(gate)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	got := e.st.account(t, "a@x")
	eq(t, "保留检查期间改的状态", got.Status, model.StatusValidationRequired)
	eq(t, "保留状态说明", got.StatusDetail, "streamGenerateContent 返回 HTTP 403")
	eq(t, "放弃检查结果，额度不变", got.Quota.Groups[0].Buckets[0].Remaining, 1.0)
	eq(t, "status 事件数", len(e.st.eventsOf(model.EventStatus)), 1)
}

func TestCheckTemporaryFailureKeepsConcurrentStatus(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	gate := make(chan struct{})
	e.api.set(func(f *fakeAPI) { f.quotaGate, f.quotaErr["a@x"] = gate, errTemp })
	done := make(chan error)
	go func() { done <- e.p.RefreshQuota(context.Background(), "a@x") }()
	if !eventually(5*time.Second, func() bool { return e.api.quotaCount("a@x") == 1 }) {
		t.Fatal("检查没有开始")
	}
	body := `{"error":{"code":403,"message":"This service has been disabled in this account for violation of Terms of Service."}}`
	e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Method: "streamGenerateContent", Status: 403, Body: []byte(body)})
	close(gate)
	<-done
	got := e.st.account(t, "a@x")
	eq(t, "状态", got.Status, model.StatusTOSSuspended)
	eq(t, "说明不被检查失败覆盖", got.StatusDetail, "streamGenerateContent 返回 HTTP 403")
}

func TestStaleCheckTemporaryFailureDoesNotCountTowardError(t *testing.T) {
	a := acct("a@x", pro(1, 1))
	a.Status = model.StatusValidationRequired
	e := newEnv(t, []model.Account{a})
	ctx := context.Background()

	gate := make(chan struct{})
	e.api.set(func(f *fakeAPI) { f.quotaGate = gate })
	done := make(chan error, 1)
	go func() { done <- e.p.RefreshQuota(ctx, "a@x") }()
	if !eventually(5*time.Second, func() bool { return e.api.quotaCount("a@x") == 1 }) {
		t.Fatal("旧检查没有开始")
	}

	// 旧检查阻塞期间，显式 Recheck 成功将账号恢复为 active 并推进额度提交序号。
	e.api.set(func(f *fakeAPI) { f.quotaGate = nil })
	if err := e.p.Recheck(ctx, "a@x"); err != nil {
		t.Fatal(err)
	}
	eq(t, "Recheck 恢复", e.st.account(t, "a@x").Status, model.StatusActive)

	// 放行旧检查并让它以临时错误结束：过期失败不应污染连续失败计数。
	e.api.set(func(f *fakeAPI) { f.quotaErr["a@x"] = errTemp })
	close(gate)
	if err := <-done; err == nil {
		t.Fatal("旧检查应返回临时错误")
	}

	// 再发生 2 次临时失败仍应保持 active，第 3 次才变为 error。
	for i := 1; i <= 2; i++ {
		if err := e.p.RefreshQuota(ctx, "a@x"); err == nil {
			t.Fatal("应返回临时错误")
		}
		eq(t, "两次新失败后仍为 active", e.st.account(t, "a@x").Status, model.StatusActive)
	}
	if err := e.p.RefreshQuota(ctx, "a@x"); err == nil {
		t.Fatal("应返回临时错误")
	}
	eq(t, "第三次新失败后变为 error", e.st.account(t, "a@x").Status, model.StatusError)
}

// startBlockedRecheck 让显式 Recheck 停在额度接口上，返回放行函数（放行后等 Recheck 结束并返回它的错误）。
func startBlockedRecheck(t *testing.T, e *env, email string) func() error {
	t.Helper()
	gate := make(chan struct{})
	e.api.set(func(f *fakeAPI) { f.quotaGate = gate })
	done := make(chan error)
	go func() { done <- e.p.Recheck(context.Background(), email) }()
	if !eventually(5*time.Second, func() bool { return e.api.quotaCount(email) == 1 }) {
		t.Fatal("Recheck 没有走到额度接口")
	}
	e.api.set(func(f *fakeAPI) { f.quotaGate = nil })
	return func() error {
		close(gate)
		return <-done
	}
}

func TestRecheckWinsOverConcurrentUnchangedCheck(t *testing.T) {
	url := "https://accounts.google.com/verify"
	a := acct("a@x", nil)
	a.Status, a.ValidationURL = model.StatusValidationRequired, url
	e := newEnv(t, []model.Account{a})
	finish := startBlockedRecheck(t, e, "a@x") // 用户已完成验证：loadCodeAssist 不再给验证链接

	// Recheck 进行中，一个更早开始的自动复查结束：仍看到验证链接，状态没变
	e.api.set(func(f *fakeAPI) { f.ca["a@x"] = model.CodeAssist{Project: project, ValidationURL: url} })
	if err := e.p.check(context.Background(), "a@x", checkFull); err != nil {
		t.Fatal(err)
	}
	eq(t, "自动复查后状态不变", e.st.account(t, "a@x").Status, model.StatusValidationRequired)

	if err := finish(); err != nil {
		t.Fatal(err)
	}
	got := e.st.account(t, "a@x")
	eq(t, "显式 Recheck 的结果写入", got.Status, model.StatusActive)
	eq(t, "清空验证链接", got.ValidationURL, "")
	if got.Quota == nil {
		t.Fatal("应写入额度")
	}
}

func TestAbandonedCheckKeepsFields(t *testing.T) {
	url := "https://accounts.google.com/verify"
	a := acct("a@x", pro(1, 1))
	a.Status, a.ValidationURL = model.StatusValidationRequired, url
	e := newEnv(t, []model.Account{a})
	finish := startBlockedRecheck(t, e, "a@x")

	body := `{"error":{"code":403,"message":"This service has been disabled in this account for violation of Terms of Service."}}`
	e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Method: "streamGenerateContent", Status: 403, Body: []byte(body)})
	if err := finish(); err != nil {
		t.Fatal(err)
	}
	got := e.st.account(t, "a@x")
	eq(t, "保留外部改的状态", got.Status, model.StatusTOSSuspended)
	eq(t, "不清空验证链接", got.ValidationURL, url)
	eq(t, "不覆盖状态说明", got.StatusDetail, "streamGenerateContent 返回 HTTP 403")
}

func TestCheckFailedSanitizesUpstreamBody(t *testing.T) {
	t.Run("账号级错误去掉原始响应体且保留日志诊断", func(t *testing.T) {
		e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
		rawBody := `{"error":{"details":[{"reason":"VALIDATION_REQUIRED"}]},"raw":"upstream-secret-body"}`
		e.api.set(func(f *fakeAPI) {
			f.caErr["a@x"] = &model.APIError{Op: "loadCodeAssist", Status: 403, Reason: "VALIDATION_REQUIRED", Body: rawBody}
		})
		err := e.p.Recheck(context.Background(), "a@x")
		if err == nil || !strings.Contains(err.Error(), "upstream-secret-body") {
			t.Fatalf("返回错误应保留原始响应体供日志记录：%v", err)
		}
		got := e.st.account(t, "a@x")
		eq(t, "状态", got.Status, model.StatusValidationRequired)
		eq(t, "状态说明", got.StatusDetail, "loadCodeAssist: HTTP 403 VALIDATION_REQUIRED")
		eq(t, "status 事件", e.lastDetail(model.EventStatus), "a@x 状态变为「需要人工验证」：loadCodeAssist: HTTP 403 VALIDATION_REQUIRED")
		if !strings.Contains(e.log.String(), "upstream-secret-body") {
			t.Fatalf("状态事件日志应保留完整错误诊断：%s", e.log.String())
		}
	})

	t.Run("临时错误与连续三次失败事件去掉原始响应体", func(t *testing.T) {
		e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
		rawBody := `<html><body>upstream-502-html-body</body></html>`
		e.api.set(func(f *fakeAPI) {
			f.quotaErr["a@x"] = &model.APIError{Op: "retrieveUserQuotaSummary", Status: 502, Body: rawBody}
		})
		ctx := context.Background()
		for i := 1; i <= 3; i++ {
			err := e.p.RefreshQuota(ctx, "a@x")
			if err == nil || !strings.Contains(err.Error(), "upstream-502-html-body") {
				t.Fatalf("第 %d 次返回错误应保留原始响应体供日志记录：%v", i, err)
			}
			eq(t, "状态说明", e.st.account(t, "a@x").StatusDetail, "上次检查失败：retrieveUserQuotaSummary: HTTP 502")
		}
		eq(t, "第三次改为 error", e.st.account(t, "a@x").Status, model.StatusError)
		eq(t, "status 事件", e.lastDetail(model.EventStatus), "a@x 状态变为「检查出错」：连续 3 次检查失败：retrieveUserQuotaSummary: HTTP 502")
		if !strings.Contains(e.log.String(), "upstream-502-html-body") {
			t.Fatalf("状态事件日志应保留完整错误诊断：%s", e.log.String())
		}
	})

	t.Run("包装过的刷新临时错误也去掉原始响应体", func(t *testing.T) {
		a := acct("a@x", pro(1, 1))
		a.AccessExpiry = t0
		e := newEnv(t, []model.Account{a})
		e.api.set(func(f *fakeAPI) {
			f.refreshErr["a@x"] = &model.APIError{Op: "token", Status: 503, Body: `raw-token-503-body`}
		})
		ctx := context.Background()
		for i := 1; i <= 3; i++ {
			err := e.p.RefreshQuota(ctx, "a@x")
			if err == nil || !strings.Contains(err.Error(), "raw-token-503-body") {
				t.Fatalf("第 %d 次返回错误应保留原始响应体供日志记录：%v", i, err)
			}
		}
		got := e.st.account(t, "a@x")
		eq(t, "状态", got.Status, model.StatusError)
		eq(t, "状态说明", got.StatusDetail, "上次检查失败：刷新 a@x 的令牌失败：token: HTTP 503")
		eq(t, "status 事件", e.lastDetail(model.EventStatus), "a@x 状态变为「检查出错」：连续 3 次检查失败：刷新 a@x 的令牌失败：token: HTTP 503")
		if !strings.Contains(e.log.String(), "raw-token-503-body") {
			t.Fatalf("状态事件日志应保留完整错误诊断：%s", e.log.String())
		}
	})

	t.Run("异步刷新丢弃错误时日志仍保留原始响应体", func(t *testing.T) {
		e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
		e.api.set(func(f *fakeAPI) {
			f.quotaErr["a@x"] = &model.APIError{Op: "retrieveUserQuotaSummary", Status: 502, Body: `async-502-body`}
		})
		for range maxCheckFailures {
			e.clk.Advance(2 * time.Minute)
			e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Status: 200})
			e.p.tasks.Wait()
		}
		got := e.st.account(t, "a@x")
		eq(t, "状态", got.Status, model.StatusError)
		eq(t, "状态说明", got.StatusDetail, "上次检查失败：retrieveUserQuotaSummary: HTTP 502")
		eq(t, "status 事件", e.lastDetail(model.EventStatus), "a@x 状态变为「检查出错」：连续 3 次检查失败：retrieveUserQuotaSummary: HTTP 502")
		if !strings.Contains(e.log.String(), "async-502-body") {
			t.Fatalf("异步刷新失败进入 error 状态时，日志应保留原始响应体：%s", e.log.String())
		}
	})
}

type checkHookAPI struct {
	*fakeAPI
	onRefresh func(ctx context.Context, rt string) (model.OAuthToken, error)
	onLoad    func(ctx context.Context, email string) (model.CodeAssist, error)
	onQuota   func(ctx context.Context, email, project string) (model.Quota, error)
}

func (a *checkHookAPI) Refresh(ctx context.Context, rt string) (model.OAuthToken, error) {
	if a.onRefresh != nil {
		return a.onRefresh(ctx, rt)
	}
	return a.fakeAPI.Refresh(ctx, rt)
}

func (a *checkHookAPI) LoadCodeAssist(ctx context.Context, at string) (model.CodeAssist, error) {
	if a.onLoad != nil {
		return a.onLoad(ctx, emailOfAT(at))
	}
	return a.fakeAPI.LoadCodeAssist(ctx, at)
}

func (a *checkHookAPI) QuotaSummary(ctx context.Context, at, proj string) (model.Quota, error) {
	if a.onQuota != nil {
		return a.onQuota(ctx, emailOfAT(at), proj)
	}
	return a.fakeAPI.QuotaSummary(ctx, at, proj)
}

type countingStore struct {
	*fakeStore
	mu      sync.Mutex
	upserts int
}

func (s *countingStore) UpsertAccount(ctx context.Context, a model.Account) error {
	s.mu.Lock()
	s.upserts++
	s.mu.Unlock()
	return s.fakeStore.UpsertAccount(ctx, a)
}

func (s *countingStore) upsertCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.upserts
}

func newHookPool(t *testing.T, st model.Store, api model.GoogleAPI, clk *clock) *Pool {
	t.Helper()
	p, err := New(st, api, Config{Now: clk.Now}, nil)
	if err != nil {
		t.Fatal(err)
	}
	p.gap = 0
	t.Cleanup(p.tasks.Wait)
	return p
}

// callGate 拦截第 target 次调用，提供 entered 信号和可重复调用的 release 函数。
type callGate struct {
	mu      sync.Mutex
	count   int
	target  int
	entered chan struct{}
	release chan struct{}
	unblock func()
}

func newCallGate(t *testing.T, target int) *callGate {
	t.Helper()
	g := &callGate{
		target:  target,
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	g.unblock = sync.OnceFunc(func() { close(g.release) })
	t.Cleanup(g.unblock)
	return g
}

func (g *callGate) hit() int {
	g.mu.Lock()
	g.count++
	n := g.count
	g.mu.Unlock()
	if n == g.target {
		close(g.entered)
		<-g.release
	}
	return n
}

func waitGate(t *testing.T, entered <-chan struct{}, done <-chan error) {
	t.Helper()
	select {
	case <-entered:
	case err := <-done:
		t.Fatalf("后台检查在进入钩子前已退出：%v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("等待后台检查进入钩子超时")
	}
}

func waitDone(t *testing.T, done <-chan error) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(5 * time.Second):
		t.Fatal("等待后台检查完成超时")
		return nil
	}
}

func TestStaleQuotaResponseDoesNotOverwriteNewer(t *testing.T) {
	baseSt := newFakeStore()
	baseSt.accounts["a@x"] = acct("a@x", pro(0.9, 1))
	baseSt.accounts["b@x"] = acct("b@x", pro(0.9, 1))
	baseSt.settings["current.gemini"] = "a@x"
	st := &countingStore{fakeStore: baseSt}
	clk := &clock{t: t0}

	g := newCallGate(t, 1)
	api := &checkHookAPI{
		fakeAPI: newFakeAPI(clk),
		onQuota: func(ctx context.Context, email, _ string) (model.Quota, error) {
			if g.hit() == 1 {
				return *pro(0.80, 1), nil
			}
			return *pro(0.05, 1), nil
		},
	}

	p := newHookPool(t, st, api, clk)
	ctx := context.Background()

	oldDone := make(chan error, 1)
	go func() { oldDone <- p.RefreshQuota(ctx, "a@x") }()
	waitGate(t, g.entered, oldDone)

	clk.Advance(time.Minute)
	if err := p.Recheck(ctx, "a@x"); err != nil {
		t.Fatal(err)
	}
	afterNew := baseSt.account(t, "a@x")
	eq(t, "新复查落盘 5%", afterNew.Quota.Groups[0].Buckets[0].Remaining, 0.05)
	upsertsBeforeOld := st.upsertCount()

	clk.Advance(time.Minute)
	g.unblock()
	if err := waitDone(t, oldDone); err != nil {
		t.Fatal(err)
	}
	got := baseSt.account(t, "a@x")
	eq(t, "旧响应不得覆盖为 80%", got.Quota.Groups[0].Buckets[0].Remaining, 0.05)
	eq(t, "被放弃的旧响应不推进 UpdatedAt", got.UpdatedAt, afterNew.UpdatedAt)
	eq(t, "被放弃的旧响应不回退 CheckedAt", got.CheckedAt, afterNew.CheckedAt)
	eq(t, "被放弃的旧响应不写 Store", st.upsertCount(), upsertsBeforeOld)

	l, err := p.Pick(ctx, gem, nil)
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "下次选号应因 5% <= 10% 切到 b@x", l.Email, "b@x")
}

func TestOlderQuotaStillCommitsWhenNewerCheckFails(t *testing.T) {
	for _, tc := range []struct {
		name            string
		initialFailures int
	}{
		{"首次临时失败", 0},
		{"第三次临时失败转error后仍可由在途旧成功恢复", maxCheckFailures - 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.accounts["a@x"] = acct("a@x", pro(0.9, 1))
			clk := &clock{t: t0}

			g := newCallGate(t, 1)
			api := &checkHookAPI{
				fakeAPI: newFakeAPI(clk),
				onQuota: func(ctx context.Context, email, _ string) (model.Quota, error) {
					if g.hit() == 1 {
						return *pro(0.42, 1), nil
					}
					return model.Quota{}, errTemp
				},
			}

			p := newHookPool(t, st, api, clk)
			p.mu.Lock()
			p.failures["a@x"] = tc.initialFailures
			p.mu.Unlock()
			ctx := context.Background()

			oldDone := make(chan error, 1)
			go func() { oldDone <- p.RefreshQuota(ctx, "a@x") }()
			waitGate(t, g.entered, oldDone)

			clk.Advance(time.Minute)
			if err := p.Recheck(ctx, "a@x"); !errors.Is(err, errTemp) {
				t.Fatalf("期望较新请求返回临时错误，得到 %v", err)
			}
			if tc.initialFailures == maxCheckFailures-1 {
				eq(t, "第三次失败后先进入 error", st.account(t, "a@x").Status, model.StatusError)
			}

			g.unblock()
			if err := waitDone(t, oldDone); err != nil {
				t.Fatal(err)
			}
			got := st.account(t, "a@x")
			eq(t, "恢复为 active", got.Status, model.StatusActive)
			eq(t, "保留有效旧成功结果", got.Quota.Groups[0].Buckets[0].Remaining, 0.42)
			eq(t, "清空失败说明", got.StatusDetail, "")
			eq(t, "重置失败计数", p.failures["a@x"], 0)
		})
	}
}

func TestStaleFailuresDoNotClobberNewerSuccess(t *testing.T) {
	classified403 := &model.APIError{Op: "retrieveUserQuotaSummary", Status: 403, Reason: "VALIDATION_REQUIRED"}
	for _, tc := range []struct {
		name      string
		failStage string
		err       error
	}{
		{"旧QuotaSummary临时失败", "quota", errTemp},
		{"旧QuotaSummary账号级403", "quota", classified403},
		{"旧LoadCodeAssist临时失败", "load", errTemp},
	} {
		t.Run(tc.name, func(t *testing.T) {
			baseSt := newFakeStore()
			baseSt.accounts["a@x"] = acct("a@x", pro(0.9, 1))
			st := &countingStore{fakeStore: baseSt}
			clk := &clock{t: t0}

			g := newCallGate(t, 1)
			baseAPI := newFakeAPI(clk)
			api := &checkHookAPI{
				fakeAPI: baseAPI,
				onLoad: func(ctx context.Context, email string) (model.CodeAssist, error) {
					if tc.failStage == "load" && g.hit() == 1 {
						return model.CodeAssist{}, tc.err
					}
					return baseAPI.LoadCodeAssist(ctx, atPrefix+email+"#1")
				},
				onQuota: func(ctx context.Context, email, _ string) (model.Quota, error) {
					if tc.failStage == "quota" && g.hit() == 1 {
						return model.Quota{}, tc.err
					}
					return *pro(0.35, 1), nil
				},
			}

			p := newHookPool(t, st, api, clk)
			ctx := context.Background()

			oldDone := make(chan error, 1)
			if tc.failStage == "load" {
				go func() { oldDone <- p.Recheck(ctx, "a@x") }()
			} else {
				go func() { oldDone <- p.RefreshQuota(ctx, "a@x") }()
			}
			waitGate(t, g.entered, oldDone)

			clk.Advance(time.Minute)
			if tc.failStage == "load" {
				if err := p.RefreshQuota(ctx, "a@x"); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := p.Recheck(ctx, "a@x"); err != nil {
					t.Fatal(err)
				}
			}
			afterNew := baseSt.account(t, "a@x")
			upsertsBeforeOld := st.upsertCount()

			clk.Advance(time.Minute)
			g.unblock()
			if err := waitDone(t, oldDone); !errors.Is(err, tc.err) {
				t.Fatalf("期望旧请求返回 %v，得到 %v", tc.err, err)
			}
			got := baseSt.account(t, "a@x")
			eq(t, "保持 active", got.Status, model.StatusActive)
			eq(t, "保持较新额度", got.Quota.Groups[0].Buckets[0].Remaining, 0.35)
			eq(t, "旧失败不得污染状态说明", got.StatusDetail, "")
			eq(t, "旧失败不得累加失败计数", p.failures["a@x"], 0)
			eq(t, "旧失败不得推进 UpdatedAt", got.UpdatedAt, afterNew.UpdatedAt)
			eq(t, "旧失败不得写 Store", st.upsertCount(), upsertsBeforeOld)
		})
	}
}

func TestTwoRecoveryChecksKeepNewerQuota(t *testing.T) {
	for _, initStatus := range []model.Status{model.StatusError, model.StatusValidationRequired} {
		t.Run(string(initStatus), func(t *testing.T) {
			a := acct("a@x", pro(0.9, 1))
			a.Status = initStatus
			st := newFakeStore()
			st.accounts["a@x"] = a
			clk := &clock{t: t0}

			g1 := newCallGate(t, 1)
			g2 := newCallGate(t, 1)
			api := &checkHookAPI{
				fakeAPI: newFakeAPI(clk),
				onQuota: func(ctx context.Context, email, _ string) (model.Quota, error) {
					if g1.hit() == 1 {
						return *pro(0.80, 1), nil
					}
					g2.hit()
					return *pro(0.0, 1), nil
				},
			}

			p := newHookPool(t, st, api, clk)
			ctx := context.Background()

			done1 := make(chan error, 1)
			go func() { done1 <- p.RefreshQuota(ctx, "a@x") }()
			waitGate(t, g1.entered, done1)

			done2 := make(chan error, 1)
			go func() { done2 <- p.Recheck(ctx, "a@x") }()
			waitGate(t, g2.entered, done2)

			g1.unblock()
			if err := waitDone(t, done1); err != nil {
				t.Fatal(err)
			}
			eq(t, "较早检查先恢复为 active", st.account(t, "a@x").Status, model.StatusActive)
			eq(t, "较早检查先写入 80%", st.account(t, "a@x").Quota.Groups[0].Buckets[0].Remaining, 0.80)

			g2.unblock()
			if err := waitDone(t, done2); err != nil {
				t.Fatal(err)
			}
			eq(t, "较新检查必须覆盖为 0%", st.account(t, "a@x").Quota.Groups[0].Buckets[0].Remaining, 0.0)
		})
	}
}

func TestStaleLoadCodeAssistDoesNotOverwriteNewerProjectWhileNewerQuotaInFlight(t *testing.T) {
	st := newFakeStore()
	st.accounts["a@x"] = acct("a@x", pro(0.9, 1))
	clk := &clock{t: t0}

	loadGate := newCallGate(t, 1)
	quotaGate := newCallGate(t, 1)
	var mu sync.Mutex
	quotaCalls := 0
	api := &checkHookAPI{
		fakeAPI: newFakeAPI(clk),
		onLoad: func(ctx context.Context, email string) (model.CodeAssist, error) {
			if loadGate.hit() == 1 {
				return model.CodeAssist{Project: "old-proj", PaidTier: "Google AI Pro"}, nil
			}
			return model.CodeAssist{Project: "new-proj", PaidTier: "Google AI Pro"}, nil
		},
		onQuota: func(ctx context.Context, email, proj string) (model.Quota, error) {
			mu.Lock()
			quotaCalls++
			mu.Unlock()
			if proj == "new-proj" {
				quotaGate.hit()
				return *pro(0.05, 1), nil
			}
			return *pro(0.80, 1), nil
		},
	}

	p := newHookPool(t, st, api, clk)
	ctx := context.Background()

	// 旧 checkFull 卡在 LoadCodeAssist；新 Recheck 写入 new-proj 后停在 QuotaSummary（quotaApplied 尚未推进）。
	oldDone := make(chan error, 1)
	go func() { oldDone <- p.check(ctx, "a@x", checkFull) }()
	waitGate(t, loadGate.entered, oldDone)

	newDone := make(chan error, 1)
	go func() { newDone <- p.Recheck(ctx, "a@x") }()
	waitGate(t, quotaGate.entered, newDone)

	// 先放行旧 checkFull：loadApplied 必须拦截 old-proj，不能回写项目导致新 Recheck 丢弃 5%。
	loadGate.unblock()
	if err := waitDone(t, oldDone); err != nil {
		t.Fatal(err)
	}
	eq(t, "旧 load 放行后项目保持 new-proj", st.account(t, "a@x").Project, "new-proj")

	quotaGate.unblock()
	if err := waitDone(t, newDone); err != nil {
		t.Fatal(err)
	}
	got := st.account(t, "a@x")
	eq(t, "最终保留 new-proj", got.Project, "new-proj")
	eq(t, "最终保留 5% 新额度", got.Quota.Groups[0].Buckets[0].Remaining, 0.05)
	eq(t, "旧 checkFull 放弃后不再多余调 QuotaSummary", quotaCalls, 1)
}

func TestStaleProjectQuotaFailureDoesNotAffectNewProject(t *testing.T) {
	classified403 := &model.APIError{Op: "retrieveUserQuotaSummary", Status: 403, Reason: "VALIDATION_REQUIRED"}
	for _, tc := range []struct {
		name string
		err  error
	}{
		{"旧项目403", classified403},
		{"旧项目临时错误", errTemp},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.accounts["a@x"] = acct("a@x", pro(0.9, 1))
			clk := &clock{t: t0}

			oldQuotaGate := newCallGate(t, 1)
			newQuotaGate := newCallGate(t, 1)
			api := &checkHookAPI{
				fakeAPI: newFakeAPI(clk),
				onLoad: func(ctx context.Context, email string) (model.CodeAssist, error) {
					return model.CodeAssist{Project: "new-proj", PaidTier: "Google AI Pro"}, nil
				},
				onQuota: func(ctx context.Context, email, proj string) (model.Quota, error) {
					if proj == project {
						oldQuotaGate.hit()
						return model.Quota{}, tc.err
					}
					newQuotaGate.hit()
					return *pro(0.45, 1), nil
				},
			}

			p := newHookPool(t, st, api, clk)
			ctx := context.Background()

			// 旧 RefreshQuota 用旧 project 停在 QuotaSummary；新 Recheck 切到 new-proj 并停在 QuotaSummary。
			oldDone := make(chan error, 1)
			go func() { oldDone <- p.RefreshQuota(ctx, "a@x") }()
			waitGate(t, oldQuotaGate.entered, oldDone)

			newDone := make(chan error, 1)
			go func() { newDone <- p.Recheck(ctx, "a@x") }()
			waitGate(t, newQuotaGate.entered, newDone)

			// 先放行旧项目失败：不得停用账号或污染失败计数，也不得阻断新项目额度提交。
			oldQuotaGate.unblock()
			if err := waitDone(t, oldDone); !errors.Is(err, tc.err) {
				t.Fatalf("期望旧请求返回 %v，得到 %v", tc.err, err)
			}
			eq(t, "旧项目失败后保持 active", st.account(t, "a@x").Status, model.StatusActive)
			eq(t, "旧项目失败不累加 failures", p.failures["a@x"], 0)

			newQuotaGate.unblock()
			if err := waitDone(t, newDone); err != nil {
				t.Fatal(err)
			}
			got := st.account(t, "a@x")
			eq(t, "新项目额度正常落盘", got.Quota.Groups[0].Buckets[0].Remaining, 0.45)
			eq(t, "新项目保持 active", got.Status, model.StatusActive)
		})
	}
}

func TestRefreshQuotaDoesNotDropRecheckLoadCodeAssistOutcome(t *testing.T) {
	tosErr := &model.APIError{Op: "loadCodeAssist", Status: 403, Reason: "TOS_VIOLATION"}
	for _, tc := range []struct {
		name       string
		ca         model.CodeAssist
		caErr      error
		wantStatus model.Status
	}{
		{"ValidationURL不被无load的RefreshQuota吞掉", model.CodeAssist{Project: project, ValidationURL: "https://accounts.google.com/verify"}, nil, model.StatusValidationRequired},
		{"TOS_VIOLATION不被无load的RefreshQuota吞掉", model.CodeAssist{}, tosErr, model.StatusTOSSuspended},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.accounts["a@x"] = acct("a@x", pro(0.9, 1))
			clk := &clock{t: t0}

			loadGate := newCallGate(t, 1)
			api := &checkHookAPI{
				fakeAPI: newFakeAPI(clk),
				onLoad: func(ctx context.Context, email string) (model.CodeAssist, error) {
					loadGate.hit()
					return tc.ca, tc.caErr
				},
			}

			p := newHookPool(t, st, api, clk)
			ctx := context.Background()

			recheckDone := make(chan error, 1)
			go func() { recheckDone <- p.Recheck(ctx, "a@x") }()
			waitGate(t, loadGate.entered, recheckDone)

			// 并发 RefreshQuota（load=false）先成功提交额度。
			if err := p.RefreshQuota(ctx, "a@x"); err != nil {
				t.Fatal(err)
			}
			eq(t, "RefreshQuota 推进 quotaApplied", p.quotaApplied["a@x"] > 0, true)

			// 放行 Recheck 的 LoadCodeAssist 结果：必须按 loadApplied 生效。
			loadGate.unblock()
			err := waitDone(t, recheckDone)
			if tc.caErr != nil && !errors.Is(err, tc.caErr) {
				t.Fatalf("期望返回 %v，得到 %v", tc.caErr, err)
			}
			if tc.caErr == nil && err != nil {
				t.Fatalf("期望 nil，得到 %v", err)
			}
			eq(t, "LoadCodeAssist 状态结果生效", st.account(t, "a@x").Status, tc.wantStatus)
		})
	}
}

func TestSameStatusExternalReportWinsOverInflightRecovery(t *testing.T) {
	url := "https://accounts.google.com/verify"
	a := acct("a@x", pro(1, 1))
	a.Status, a.ValidationURL = model.StatusValidationRequired, url
	e := newEnv(t, []model.Account{a})
	finish := startBlockedRecheck(t, e, "a@x")

	// 外部推理请求再次回报同状态 VALIDATION_REQUIRED（403）：虽状态值未变，但必须推进 statusVer 阻断在途恢复。
	body := `{"error":{"details":[{"reason":"VALIDATION_REQUIRED"}]}}`
	e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Method: "streamGenerateContent", Status: 403, Body: []byte(body)})
	if err := finish(); err != nil {
		t.Fatal(err)
	}
	got := e.st.account(t, "a@x")
	eq(t, "外部同状态 403 阻断在途恢复", got.Status, model.StatusValidationRequired)
	eq(t, "保留外部 403 说明", got.StatusDetail, "streamGenerateContent 返回 HTTP 403")

	t.Run("同状态invalid_grant阻断更早在途恢复", func(t *testing.T) {
		st := newFakeStore()
		a := acct("b@x", pro(1, 1))
		a.Status = model.StatusReauthRequired
		st.accounts["b@x"] = a
		clk := &clock{t: t0}

		api := &checkHookAPI{fakeAPI: newFakeAPI(clk)}
		p := newHookPool(t, st, api, clk)
		qGate := newCallGate(t, 1)
		var refreshCalls sync.Mutex
		nRefresh := 0
		invalidGrant := &model.APIError{Op: "token", Status: 400, Reason: "invalid_grant"}
		api.onRefresh = func(ctx context.Context, rt string) (model.OAuthToken, error) {
			refreshCalls.Lock()
			nRefresh++
			n := nRefresh
			refreshCalls.Unlock()
			if n == 1 {
				return model.OAuthToken{AccessToken: atPrefix + "b@x#1", Expiry: t0.Add(time.Hour)}, nil
			}
			return model.OAuthToken{}, invalidGrant
		}
		api.onQuota = func(ctx context.Context, email, _ string) (model.Quota, error) {
			qGate.hit()
			return *pro(0.9, 1), nil
		}

		ctx := context.Background()
		oldDone := make(chan error, 1)
		go func() { oldDone <- p.RefreshQuota(ctx, "b@x") }()
		waitGate(t, qGate.entered, oldDone)

		// 更新发起的 Recheck 遭遇 invalid_grant：即使状态本就是 reauth_required，也必须推进 statusVer 阻断旧恢复。
		if err := p.Recheck(ctx, "b@x"); !errors.Is(err, invalidGrant) {
			t.Fatalf("期望 Recheck 返回 invalid_grant，得到 %v", err)
		}
		qGate.unblock()
		if err := waitDone(t, oldDone); err != nil {
			t.Fatal(err)
		}
		eq(t, "旧恢复不得抹除较新的 invalid_grant", st.account(t, "b@x").Status, model.StatusReauthRequired)
	})
}

func TestCheckedAtPreservesResetSinceCheckAndTokenFailure(t *testing.T) {
	t.Run("resetSinceCheck_preserved_on_older_commit", func(t *testing.T) {
		resetAt := t0.Add(time.Minute)
		preReset := &model.Quota{Groups: []model.GroupQuota{
			{Group: gem, Buckets: []model.Bucket{{Remaining: 0, ResetTime: resetAt}}},
			{Group: model.Group3P, Buckets: []model.Bucket{{Remaining: 1}}},
		}}
		st := newFakeStore()
		st.accounts["a@x"] = acct("a@x", pro(0.5, 1))
		clk := &clock{t: t0}

		g := newCallGate(t, 1)
		api := &checkHookAPI{
			fakeAPI: newFakeAPI(clk),
			onQuota: func(ctx context.Context, email, _ string) (model.Quota, error) {
				if g.hit() == 1 {
					return *preReset, nil
				}
				return model.Quota{}, errTemp
			},
		}

		p := newHookPool(t, st, api, clk)
		ctx := context.Background()

		oldDone := make(chan error, 1)
		go func() { oldDone <- p.RefreshQuota(ctx, "a@x") }()
		waitGate(t, g.entered, oldDone)

		clk.Advance(2 * time.Minute)
		if err := p.Recheck(ctx, "a@x"); !errors.Is(err, errTemp) {
			t.Fatalf("期望新检查失败，得到 %v", err)
		}
		g.unblock()
		if err := waitDone(t, oldDone); err != nil {
			t.Fatal(err)
		}
		got := st.account(t, "a@x")
		eq(t, "CheckedAt 反映提交快照的观测时间", got.CheckedAt, t0)
		if jobs := p.dueJobs(clk.Now()); len(jobs) != 1 || jobs[0].email != "a@x" {
			t.Fatalf("resetSinceCheck 应触发立即刷新，得到 jobs=%+v", jobs)
		}
	})

	t.Run("check_token_invalid_grant_updates_checkedAt_in_single_write", func(t *testing.T) {
		baseSt := newFakeStore()
		a := acct("a@x", pro(1, 1))
		a.AccessExpiry = t0
		a.CheckedAt = t0.Add(-time.Hour)
		baseSt.accounts["a@x"] = a
		st := &countingStore{fakeStore: baseSt}
		clk := &clock{t: t0}
		api := newFakeAPI(clk)
		api.refreshErr["a@x"] = &model.APIError{Op: "token", Status: 400, Reason: "invalid_grant"}

		p := newHookPool(t, st, api, clk)
		if err := p.RefreshQuota(context.Background(), "a@x"); err == nil {
			t.Fatal("期望返回 invalid_grant 错误")
		}
		got := baseSt.account(t, "a@x")
		eq(t, "状态变为 reauth_required", got.Status, model.StatusReauthRequired)
		eq(t, "检查触发的 invalid_grant 更新 CheckedAt", got.CheckedAt, t0)
		eq(t, "仅一次落盘写入", st.upsertCount(), 1)
	})
}

func TestRemoveAndReaddIsolatesInflightCheckAndToken(t *testing.T) {
	t.Run("quota_cleanup_and_pointer_isolation", func(t *testing.T) {
		baseSt := newFakeStore()
		baseSt.accounts["a@x"] = acct("a@x", pro(0.9, 1))
		st := &countingStore{fakeStore: baseSt}
		clk := &clock{t: t0}

		oldGate := newCallGate(t, 2)
		newGate := newCallGate(t, 1)
		api := &checkHookAPI{
			fakeAPI: newFakeAPI(clk),
			onQuota: func(ctx context.Context, email, _ string) (model.Quota, error) {
				n := oldGate.hit()
				switch n {
				case 1:
					return *pro(0.9, 1), nil
				case 2:
					return *pro(0.12, 1), nil
				default:
					newGate.hit()
					return *pro(0.77, 1), nil
				}
			},
		}

		p := newHookPool(t, st, api, clk)
		ctx := context.Background()

		// 先完成一次 Recheck，确保 loadApplied 与 quotaApplied 都已写入真实序号。
		if err := p.Recheck(ctx, "a@x"); err != nil {
			t.Fatal(err)
		}
		p.mu.Lock()
		hadLoad, hadQuota := p.loadApplied["a@x"] > 0, p.quotaApplied["a@x"] > 0
		p.mu.Unlock()
		eq(t, "预热填充 loadApplied", hadLoad, true)
		eq(t, "预热填充 quotaApplied", hadQuota, true)

		// 旧实例发起 Recheck 并停在 QuotaSummary。
		oldDone := make(chan error, 1)
		go func() { oldDone <- p.Recheck(ctx, "a@x") }()
		waitGate(t, oldGate.entered, oldDone)

		// 删号必须同时清理 loadApplied 与 quotaApplied。
		if err := p.RemoveAccount(ctx, "a@x"); err != nil {
			t.Fatal(err)
		}
		p.mu.Lock()
		_, leakedLoad := p.loadApplied["a@x"]
		_, leakedQuota := p.quotaApplied["a@x"]
		p.mu.Unlock()
		eq(t, "RemoveAccount 清理 loadApplied", leakedLoad, false)
		eq(t, "RemoveAccount 清理 quotaApplied", leakedQuota, false)

		// 异步 AddAccount 并让新实例停在 QuotaSummary（此时新实例尚未提交 quotaApplied）。
		addDone := make(chan error, 1)
		go func() {
			_, err := p.AddAccount(ctx, model.OAuthToken{Email: "a@x", RefreshToken: rtPrefix + "a@x#new"}, "readded")
			addDone <- err
		}()
		waitGate(t, newGate.entered, addDone)

		// 先放行旧实例：完全靠 orig 指针隔离拦截，不得写入 12% 或触发 Store 写入。
		upsertsBeforeOld := st.upsertCount()
		oldGate.unblock()
		if err := waitDone(t, oldDone); err != nil {
			t.Fatal(err)
		}
		eq(t, "旧实例未修改新实例 Store", st.upsertCount(), upsertsBeforeOld)
		if baseSt.account(t, "a@x").Quota != nil {
			t.Fatal("旧实例不得把 12% 写入尚未提交额度的新实例")
		}

		// 放行新实例提交 77%。
		newGate.unblock()
		if err := waitDone(t, addDone); err != nil {
			t.Fatal(err)
		}
		eq(t, "新实例正常落盘 77%", baseSt.account(t, "a@x").Quota.Groups[0].Buckets[0].Remaining, 0.77)
	})

	t.Run("token_refresh_isolated_across_remove_and_readd", func(t *testing.T) {
		invalidGrant := &model.APIError{Op: "token", Status: 400, Reason: "invalid_grant"}
		for _, tc := range []struct {
			name string
			err  error
		}{
			{"旧刷新成功不覆盖新实例凭据", nil},
			{"旧刷新invalid_grant不把新实例标成reauth", invalidGrant},
		} {
			t.Run(tc.name, func(t *testing.T) {
				st := newFakeStore()
				a := acct("a@x", pro(1, 1))
				a.RefreshToken = rtPrefix + "a@x#old"
				a.AccessExpiry = t0
				st.accounts["a@x"] = a
				clk := &clock{t: t0}

				g := newCallGate(t, 1)
				baseAPI := newFakeAPI(clk)
				api := &checkHookAPI{
					fakeAPI: baseAPI,
					onRefresh: func(ctx context.Context, rt string) (model.OAuthToken, error) {
						if strings.HasSuffix(rt, "#old") {
							g.hit()
							if tc.err != nil {
								return model.OAuthToken{}, tc.err
							}
							return model.OAuthToken{AccessToken: atPrefix + "a@x#stale", RefreshToken: rtPrefix + "a@x#stale", Expiry: t0.Add(time.Hour)}, nil
						}
						return baseAPI.Refresh(ctx, rt)
					},
				}

				p := newHookPool(t, st, api, clk)
				ctx := context.Background()

				oldDone := make(chan error, 1)
				var oldTok string
				go func() {
					tok, err := p.Token(ctx, "a@x", true)
					oldTok = tok
					oldDone <- err
				}()
				waitGate(t, g.entered, oldDone)

				if err := p.RemoveAccount(ctx, "a@x"); err != nil {
					t.Fatal(err)
				}
				if _, err := p.AddAccount(ctx, model.OAuthToken{Email: "a@x", RefreshToken: rtPrefix + "a@x#new"}, "readded"); err != nil {
					t.Fatal(err)
				}

				g.unblock()
				err := waitDone(t, oldDone)
				if tc.err != nil {
					if !errors.Is(err, tc.err) {
						t.Fatalf("期望旧刷新返回 %v，得到 %v", tc.err, err)
					}
				} else if !errors.Is(err, model.ErrNotFound) || oldTok != "" {
					t.Fatalf("旧实例被替换后刷新不得返回过期令牌：tok=%q err=%v", oldTok, err)
				}
				got := st.account(t, "a@x")
				eq(t, "新实例保持 active", got.Status, model.StatusActive)
				eq(t, "新实例 refresh_token 不被覆盖", got.RefreshToken, rtPrefix+"a@x#new")
			})
		}
	})

	t.Run("stale_429_refresh_does_not_cooldown_replacement", func(t *testing.T) {
		resetAt := t0.Add(2 * time.Hour)
		zeroQuota := &model.Quota{Groups: []model.GroupQuota{
			{Group: gem, Buckets: []model.Bucket{{Remaining: 0, ResetTime: resetAt}}},
			{Group: model.Group3P, Buckets: []model.Bucket{{Remaining: 1}}},
		}}
		st := newFakeStore()
		st.accounts["a@x"] = acct("a@x", pro(1, 1))
		clk := &clock{t: t0}

		api := &checkHookAPI{fakeAPI: newFakeAPI(clk)}
		p := newHookPool(t, st, api, clk)
		// 在 newHookPool 之后注册 callGate，确保 t.Cleanup LIFO 先 unblock 再 tasks.Wait，不会死锁。
		g := newCallGate(t, 1)
		api.onQuota = func(ctx context.Context, email, _ string) (model.Quota, error) {
			g.hit()
			return *zeroQuota, nil
		}
		ctx := context.Background()

		p.Report(ctx, model.Attempt{Email: "a@x", Group: gem, Status: 429})
		select {
		case <-g.entered:
		case <-time.After(5 * time.Second):
			t.Fatal("等待 429 后台刷新进入 QuotaSummary 超时")
		}

		if err := p.RemoveAccount(ctx, "a@x"); err != nil {
			t.Fatal(err)
		}
		if _, err := p.AddAccount(ctx, model.OAuthToken{Email: "a@x", RefreshToken: rtPrefix + "a@x#new"}, "readded"); err != nil {
			t.Fatal(err)
		}
		g.unblock()
		p.tasks.Wait()

		cds, err := st.ListCooldowns(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(cds) != 0 {
			t.Fatalf("旧实例的 429 续期不得给重加的新实例写入冷却：%v", cds)
		}
	})
}

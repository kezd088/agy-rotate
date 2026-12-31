package pool

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/upstream"
)

// checkMode 是检查的方式。
type checkMode int

const (
	checkQuota  checkMode = iota // 刷新额度：非 active/error 的号额外调 loadCodeAssist
	checkFull                    // 自动复查（Run、Import）：每次调 loadCodeAssist
	checkManual                  // 显式 Recheck、重新授权：唯一能把 tos_suspended 恢复的方式
)

// RefreshQuota 立即刷新一个账号的额度。状态不是 active/error 的账号等同 Recheck；
// tos_suspended 的号返回 ErrInvalid，只能用 Recheck 恢复（RefreshAll 等后台流程静默跳过）。
func (p *Pool) RefreshQuota(ctx context.Context, email string) error {
	p.mu.Lock()
	a, ok := p.accounts[email]
	tos := ok && a.Status == model.StatusTOSSuspended
	p.mu.Unlock()
	if tos {
		return fmt.Errorf("%w: 账号因违反服务条款被停用，确认无误后点“重新检查”恢复", model.ErrInvalid)
	}
	return p.check(ctx, email, checkQuota)
}

// Recheck 重新调用 loadCodeAssist 和额度接口，并据结果更新账号状态。
func (p *Pool) Recheck(ctx context.Context, email string) error {
	return p.check(ctx, email, checkManual)
}

func (p *Pool) check(ctx context.Context, email string, mode checkMode) error {
	key := fmt.Sprintf("%d:%s", mode, email)
	_, err := p.checks.do(ctx, key, func(ctx context.Context) (struct{}, error) {
		return struct{}{}, p.runCheck(ctx, email, mode)
	})
	return err
}

// runCheck 依次取令牌、按需 loadCodeAssist、查额度，并据结果更新账号。
// 检查期间状态被别处改过（例如推理请求返回 403）时，不用检查结果覆盖状态。
func (p *Pool) runCheck(ctx context.Context, email string, mode checkMode) error {
	p.mu.Lock()
	a, ok := p.accounts[email]
	if !ok {
		p.mu.Unlock()
		return notFound(email)
	}
	if a.Status == model.StatusTOSSuspended && mode != checkManual {
		// 静默封禁的号额度接口一切正常，只有生成请求返回 403，自动流程不能把它放回轮换
		p.mu.Unlock()
		return nil
	}
	a.CheckedAt = p.now() // 各条结束路径都会写穿 Store
	ver := p.statusVer[email]
	p.checkSeq++
	seq := p.checkSeq
	project := a.Project
	// 非 active/error 的号额度接口能通不代表已恢复，要重新看 loadCodeAssist
	load := mode != checkQuota || project == "" || a.Status != model.StatusActive && a.Status != model.StatusError
	// 需要重新授权的号缓存的 access token 可能还没过期，强制刷新才能确认 refresh_token 是否可用
	force := a.Status == model.StatusReauthRequired
	proxyURL := a.ProxyURL
	p.mu.Unlock()

	tok, err := p.Token(ctx, email, force)
	if err != nil {
		return p.checkFailed(email, err, ver, seq)
	}
	// 检查和额度查询走账号自己的代理
	pctx := model.WithExitProxy(ctx, proxyURL)
	if load {
		ca, err := p.api.LoadCodeAssist(pctx, tok)
		if err != nil {
			return p.checkFailed(email, err, ver, seq)
		}
		if ca.Project != "" {
			project = ca.Project
		}
		// 验证链接跟着状态一起写，检查结果被放弃时不动它
		apply := func(a *model.Account) {
			a.Project = project
			a.TierID, a.TierName, a.PaidTier = ca.TierID, ca.TierName, ca.PaidTier
		}
		if ca.ValidationURL != "" {
			p.setStatus(email, model.StatusValidationRequired, "Google 要求人工验证", func(a *model.Account) {
				apply(a)
				a.ValidationURL = ca.ValidationURL
			}, ver)
			return nil
		}
		if err := p.update(email, apply); errors.Is(err, model.ErrNotFound) {
			return err
		}
	}
	// 先后按发出额度查询的时刻算：取令牌和 loadCodeAssist 可能很慢，期间别的检查已经查过一次
	p.mu.Lock()
	p.checkSeq++
	seq = p.checkSeq
	p.mu.Unlock()
	q, err := p.api.QuotaSummary(pctx, tok, project)
	if err != nil {
		return p.checkFailed(email, err, ver, seq)
	}
	p.clearProxyError(email)
	// Quota 只整体替换、不原地修改，State 和 Store 快照可以安全共享指针
	p.setStatus(email, model.StatusActive, "", func(a *model.Account) {
		a.ValidationURL = ""
		// 不同方式的检查可以并发，先发出的查询可能后返回，不能用旧额度盖掉新额度
		if seq > p.quotaSeq[email] {
			a.Quota, p.quotaSeq[email] = &q, seq
		}
	}, ver)
	return nil
}

// checkFailed 处理检查失败：账号层面的问题直接改状态；临时错误只记在 StatusDetail，
// 连续 maxCheckFailures 次才把 active 改成 error。检查期间状态被别处改过、或更晚发起的检查已经成功时，
// 临时错误已经过时，不动状态和说明。
func (p *Pool) checkFailed(email string, err error, ver, seq int64) error {
	if errors.Is(err, model.ErrNotFound) {
		return err
	}
	msg := model.PublicMessage(err)
	// 代理连不上单独记：不改账号状态、不累计检查失败次数，也不改启用开关
	if upstream.IsProxyError(err) {
		p.noteProxyError(email, err)
		return err
	}
	// 已经连上 Google 了，说明代理是通的
	p.clearProxyError(email)
	if st, ok := model.StatusForError(err); ok {
		p.setStatus(email, st, msg, nil, ver, "err", err)
		return err
	}
	var toError bool
	p.update(email, func(a *model.Account) {
		if p.statusVer[email] != ver || seq < p.quotaSeq[email] {
			return
		}
		p.failures[email]++
		a.StatusDetail = "上次检查失败：" + msg
		if p.failures[email] >= maxCheckFailures && a.Status == model.StatusActive {
			p.statusVer[email]++
			a.Status, toError = model.StatusError, true
		}
	})
	if toError {
		p.addEvent(model.EventStatus, email, "",
			fmt.Sprintf("%s 状态变为「%s」：连续 %d 次检查失败：%s", email, statusText(model.StatusError), maxCheckFailures, msg),
			"err", err)
	}
	return err
}

// RefreshAll 在后台并行刷新全部启用账号的额度，立即返回。
func (p *Pool) RefreshAll(ctx context.Context) error {
	var jobs []job
	p.mu.Lock()
	for _, a := range p.accounts {
		if a.Enabled && a.RefreshToken != "" {
			jobs = append(jobs, job{a.Email, checkQuota})
		}
	}
	p.mu.Unlock()
	sortJobs(jobs)
	p.goTask(func(ctx context.Context) { p.runJobs(ctx, jobs) })
	return nil
}

// job 是一次后台检查。
type job struct {
	email string
	mode  checkMode
}

func sortJobs(jobs []job) {
	slices.SortFunc(jobs, func(a, b job) int { return strings.Compare(a.email, b.email) })
}

// runJobs 用最多 CheckConcurrency 个 worker 并行执行检查，全部结束后返回；ctx 结束时停止。
// 每个 worker 相邻两次检查间隔 p.gap；多个批次同时进行时共用 p.checkSlots，总并发仍不超过上限。
func (p *Pool) runJobs(ctx context.Context, jobs []job) {
	queue := make(chan job, len(jobs))
	for _, j := range jobs {
		queue <- j
	}
	close(queue)
	var wg sync.WaitGroup
	for range min(p.cfg.CheckConcurrency, len(jobs)) {
		wg.Go(func() {
			first := true
			for j := range queue {
				if !first && !sleep(ctx, p.gap) {
					return
				}
				first = false
				select {
				case <-ctx.Done():
					return
				case p.checkSlots <- struct{}{}:
				}
				if ctx.Err() == nil {
					if err := p.check(ctx, j.email, j.mode); err != nil {
						p.log.Warn("检查账号失败", "email", j.email, "err", err)
					}
				}
				<-p.checkSlots
			}
		})
	}
	wg.Wait()
}

// sleep 等待 d，ctx 先结束时返回 false。
func sleep(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// Run 阻塞到 ctx 结束：每分钟刷新到期的额度、复查异常账号、清理过期冷却，每天清理 14 天前的记录。
// 返回前取消并等待全部后台任务。
func (p *Pool) Run(ctx context.Context) {
	defer p.shutdown()
	t := time.NewTicker(tickInterval)
	defer t.Stop()
	for {
		p.tick(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (p *Pool) tick(ctx context.Context) {
	now := p.now()
	p.dropExpiredCooldowns(now)
	if now.Sub(p.lastPrune) >= 24*time.Hour {
		if err := p.st.Prune(ctx, now.Add(-pruneAge)); err != nil {
			p.log.Warn("清理旧记录失败", "err", err)
		} else {
			p.lastPrune = now
		}
	}
	p.runJobs(ctx, p.dueJobs(now))
}

// dueJobs 列出到期的后台检查：额度超过 QuotaInterval 未刷新、或耗尽窗口在上次检查后已重置的 active 账号刷新额度；
// validation_required、error 账号超过 RecheckInterval 未检查的做 Recheck。禁用和缺少授权的账号不动。
func (p *Pool) dueJobs(now time.Time) []job {
	var jobs []job
	p.mu.Lock()
	for _, a := range p.accounts {
		if !a.Enabled || a.RefreshToken == "" {
			continue
		}
		if p.proxyErrs[a.Email] != "" {
			if now.Sub(a.CheckedAt) >= p.cfg.ProxyRecheckInterval {
				jobs = append(jobs, job{a.Email, checkQuota})
			}
			continue
		}
		switch a.Status {
		case model.StatusActive:
			if now.Sub(a.CheckedAt) >= p.cfg.QuotaInterval || resetSinceCheck(a, now) {
				jobs = append(jobs, job{a.Email, checkQuota})
			}
		case model.StatusValidationRequired, model.StatusError:
			if now.Sub(a.CheckedAt) >= p.cfg.RecheckInterval {
				jobs = append(jobs, job{a.Email, checkFull})
			}
		}
	}
	p.mu.Unlock()
	sortJobs(jobs)
	return jobs
}

// resetSinceCheck 表示有耗尽的窗口在上次检查之后已经到了重置时间。
func resetSinceCheck(a *model.Account, now time.Time) bool {
	if a.Quota == nil {
		return false
	}
	for _, gq := range a.Quota.Groups {
		for _, b := range gq.Buckets {
			if b.Remaining <= 0 && !b.ResetTime.IsZero() && !b.ResetTime.After(now) && a.CheckedAt.Before(b.ResetTime) {
				return true
			}
		}
	}
	return false
}

func (p *Pool) dropExpiredCooldowns(now time.Time) {
	var expired []cdKey
	p.mu.Lock()
	for k, c := range p.cooldowns {
		if !c.Until.After(now) {
			delete(p.cooldowns, k)
			expired = append(expired, k)
		}
	}
	p.mu.Unlock()
	for _, k := range expired {
		p.saveCooldown(k)
	}
}

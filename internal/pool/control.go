package pool

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/upstream"
)

// State 返回看板需要的完整状态。
func (p *Pool) State(ctx context.Context) (model.State, error) {
	now := p.now()
	counts, err := p.st.RequestCounts(ctx, now.Add(-24*time.Hour))
	if err != nil {
		return model.State{}, err
	}
	events, err := p.st.RecentEvents(ctx, eventLimit)
	if err != nil {
		return model.State{}, err
	}
	if events == nil {
		events = []model.Event{}
	}
	p.mu.Lock()
	s := model.State{
		Now:       now,
		Threshold: p.threshold,
		Current:   maps.Clone(p.current),
		LastUsed:  maps.Clone(p.lastUsed),
		Accounts:  make([]model.AccountView, 0, len(p.accounts)),
		Events:    events,
	}
	for _, a := range p.accounts {
		s.Accounts = append(s.Accounts, p.view(a, counts, now))
	}
	p.mu.Unlock()
	slices.SortFunc(s.Accounts, func(x, y model.AccountView) int {
		if xa, ya := x.Status == model.StatusActive, y.Status == model.StatusActive; xa != ya {
			if xa {
				return -1
			}
			return 1
		}
		return cmp.Or(naturalCompare(x.Note, y.Note), strings.Compare(x.Email, y.Email))
	})
	return s, nil
}

// naturalCompare 按自然顺序比较：连续数字按数值比较，例如 P2 < P10 < P19。
func naturalCompare(a, b string) int {
	for a != "" && b != "" {
		da, db := isDigit(a[0]), isDigit(b[0])
		if da != db {
			return strings.Compare(a, b)
		}
		ra, rb := run(a, da), run(b, db)
		a, b = a[len(ra):], b[len(rb):]
		var c int
		if da {
			ra, rb = strings.TrimLeft(ra, "0"), strings.TrimLeft(rb, "0")
			c = cmp.Compare(len(ra), len(rb)) // 去掉前导零后位数多的数值大，不会溢出
		}
		if c = cmp.Or(c, strings.Compare(ra, rb)); c != 0 {
			return c
		}
	}
	return cmp.Compare(len(a), len(b))
}

func isDigit(c byte) bool { return '0' <= c && c <= '9' }

// run 返回 s 开头连续的数字（digit 为 true）或非数字段。
func run(s string, digit bool) string {
	i := 0
	for i < len(s) && isDigit(s[i]) == digit {
		i++
	}
	return s[:i]
}

// view 生成不含令牌的账号视图，调用方持有 p.mu。
func (p *Pool) view(a *model.Account, counts map[string]model.RequestCount, now time.Time) model.AccountView {
	v := model.AccountView{
		Email: a.Email, Note: a.Note, Status: a.Status, StatusDetail: a.StatusDetail,
		ValidationURL: a.ValidationURL, Enabled: a.Enabled, TierName: a.TierName, PaidTier: a.PaidTier,
		Quota: a.Quota, CheckedAt: a.CheckedAt, LastUsedAt: a.LastUsedAt, Requests24h: counts[a.Email],
		Inflight: p.loads[a.Email].infer, MaxConcurrent: p.limitOf(a.Email), MaxConcurrency: a.MaxConcurrency, Priority: a.Priority,
		Weight: weightOf(a), LoadFactor: a.LoadFactor, RoutingOff: a.RoutingOff,
		Proxy: model.ProxyLabel(a.ProxyURL), ProxyError: p.proxyErrs[a.Email],
	}
	for _, g := range model.Groups {
		if c, ok := p.cooldowns[cdKey{a.Email, g}]; ok && c.Until.After(now) {
			v.Cooldowns = append(v.Cooldowns, c)
		}
		if p.current[g] == a.Email {
			v.CurrentFor = append(v.CurrentFor, g)
		}
	}
	return v
}

// AddAccount 用授权得到的令牌新增或更新账号，同步做一次 Recheck。
// 账号必须有付费订阅：试用版、免费号返回 ErrNotPaid，订阅查不到时返回错误，都不写入账号池。
// Recheck 失败不算添加失败，结果体现在返回的状态里。
func (p *Pool) AddAccount(ctx context.Context, tok model.OAuthToken, note, proxyURL string) (model.AccountView, error) {
	item := model.ImportItem{
		Email: tok.Email, RefreshToken: tok.RefreshToken,
		AccessToken: tok.AccessToken, AccessExpiry: tok.Expiry, Note: note,
		ProxyURL: strings.TrimSpace(proxyURL),
	}
	if err := p.checkPaid(ctx, &item); err != nil {
		return model.AccountView{}, err
	}
	emails, res, err := p.upsert(ctx, []model.ImportItem{item})
	if err != nil {
		return model.AccountView{}, err
	}
	email := emails[0]
	detail := "更新账号 " + email + " 的授权"
	if res.Added > 0 {
		detail = "新增账号 " + email
	}
	p.addEvent(model.EventAccount, email, "", detail)
	if err := p.Recheck(ctx, email); err != nil {
		p.log.Warn("新账号检查失败", "email", email, "err", err)
	}
	now := p.now()
	counts, err := p.st.RequestCounts(ctx, now.Add(-24*time.Hour))
	if err != nil {
		return model.AccountView{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	a, ok := p.accounts[email]
	if !ok {
		return model.AccountView{}, notFound(email)
	}
	return p.view(a, counts, now), nil
}

// Import 批量新增或更新账号。先按邮箱并发检查订阅，非付费 Pro 和检查失败的账号不导入，原因放在 Skipped 里；
// 其余条目写入后立即返回，复查在后台并行进行，不会恢复 tos_suspended 的号。
func (p *Pool) Import(ctx context.Context, items []model.ImportItem) (model.ImportResult, error) {
	// 代理地址格式先在进网络检查前校验，错误地址整批退回而不是逐个记成跳过
	for i := range items {
		proxyURL := strings.TrimSpace(items[i].ProxyURL)
		items[i].ProxyURL = proxyURL
		if proxyURL == "" {
			continue
		}
		if _, err := upstream.Dialer(proxyURL); err != nil {
			return model.ImportResult{}, fmt.Errorf("%w：%s 的代理地址格式不对：%s", model.ErrInvalid, strings.ToLower(strings.TrimSpace(items[i].Email)), err)
		}
	}
	kept, skipped := p.filterPaid(ctx, slices.Clone(items))
	emails, res, err := p.upsert(ctx, kept)
	res.Skipped = skipped
	if err != nil || len(emails) == 0 && len(skipped) == 0 {
		return res, err
	}
	detail := fmt.Sprintf("导入账号：新增 %d 个，更新 %d 个", res.Added, res.Updated)
	if len(skipped) > 0 {
		detail += fmt.Sprintf("，跳过 %d 个（非付费 Pro 或订阅检查失败）", len(skipped))
	}
	p.addEvent(model.EventAccount, "", "", detail)
	jobs := make([]job, len(emails))
	for i, e := range emails {
		jobs[i] = job{e, checkFull}
	}
	p.goTask(func(ctx context.Context) { p.runJobs(ctx, jobs) })
	return res, nil
}

// importCheckParallel 是导入时同时检查订阅的账号数。
const importCheckParallel = 6

// filterPaid 按邮箱并发检查订阅，去掉非付费 Pro 和检查失败的账号，返回保留的条目和跳过原因。
// 同一邮箱只查一次，用它第一条带令牌的条目；查到的新令牌写回那一条。
func (p *Pool) filterPaid(ctx context.Context, items []model.ImportItem) ([]model.ImportItem, []model.ImportSkip) {
	norm := func(e string) string { return strings.ToLower(strings.TrimSpace(e)) }
	hasToken := func(it model.ImportItem) bool { return it.RefreshToken != "" || it.AccessToken != "" }
	first := map[string]int{}
	var order []string
	for i, it := range items {
		e := norm(it.Email)
		j, ok := first[e]
		switch {
		case !ok:
			first[e] = i
			order = append(order, e)
		case !hasToken(items[j]) && hasToken(it):
			first[e] = i
		}
	}
	errs := make([]error, len(order))
	sem := make(chan struct{}, importCheckParallel)
	var wg sync.WaitGroup
	for k, e := range order {
		wg.Go(func() {
			sem <- struct{}{}
			defer func() { <-sem }()
			errs[k] = p.checkPaid(ctx, &items[first[e]])
		})
	}
	wg.Wait()
	bad := map[string]bool{}
	var skipped []model.ImportSkip
	for k, e := range order {
		if errs[k] != nil {
			bad[e] = true
			skipped = append(skipped, model.ImportSkip{Email: e, Reason: model.PublicMessage(errs[k])})
		}
	}
	kept := make([]model.ImportItem, 0, len(items))
	for _, it := range items {
		if !bad[norm(it.Email)] {
			kept = append(kept, it)
		}
	}
	return kept, skipped
}

// checkPaid 确认条目对应的账号有付费订阅，试用版、免费号返回 ErrNotPaid。换到的新令牌写回条目。
// 条目没有邮箱、或新账号没有任何令牌时返回 nil，交给 upsert 按原规则报错。
func (p *Pool) checkPaid(ctx context.Context, it *model.ImportItem) error {
	email := strings.ToLower(strings.TrimSpace(it.Email))
	if email == "" {
		return nil
	}
	// 第一次订阅检查也走这个账号的代理：新账号用条目里的代理，已有账号没给代理时沿用原代理
	proxyURL := strings.TrimSpace(it.ProxyURL)
	if proxyURL == "" {
		p.mu.Lock()
		if a, ok := p.accounts[email]; ok {
			proxyURL = a.ProxyURL
		}
		p.mu.Unlock()
	}
	ctx = model.WithExitProxy(ctx, proxyURL)
	var at string
	switch {
	case it.AccessToken != "" && it.AccessExpiry.Sub(p.now()) > tokenMinTTL:
		at = it.AccessToken
	case it.RefreshToken != "":
		tok, err := p.api.Refresh(ctx, it.RefreshToken)
		if err != nil {
			return fmt.Errorf("刷新令牌失败：%w", err)
		}
		at = tok.AccessToken
		it.AccessToken, it.AccessExpiry = tok.AccessToken, tok.Expiry
		if tok.RefreshToken != "" {
			it.RefreshToken = tok.RefreshToken
		}
	default:
		p.mu.Lock()
		_, exists := p.accounts[email]
		p.mu.Unlock()
		if !exists {
			return nil
		}
		var err error
		if at, err = p.Token(ctx, email, false); err != nil {
			return fmt.Errorf("获取令牌失败：%w", err)
		}
	}
	ca, err := p.api.LoadCodeAssist(ctx, at)
	if err != nil {
		return fmt.Errorf("查询订阅失败：%w", err)
	}
	if !ca.IsPaid() {
		return fmt.Errorf("%w，这个号的订阅是「%s」", model.ErrNotPaid, cmp.Or(ca.PaidTier, "免费"))
	}
	return nil
}

// upsert 规范化、校验并合并一批条目，按输入顺序返回去重后的邮箱。
// 邮箱转小写；新账号默认启用、状态 active；已有账号的 refresh_token、access token、备注为空时保留旧值。
// 整批在一个事务里写入，成功后才放进账号池；任何一条不合法或写入失败时整批不生效。
func (p *Pool) upsert(ctx context.Context, items []model.ImportItem) ([]string, model.ImportResult, error) {
	if len(items) == 0 {
		return nil, model.ImportResult{}, nil
	}
	p.persistMu.Lock()
	defer p.persistMu.Unlock()
	now := p.now()
	p.mu.Lock()
	oldProxy := map[string]string{}
	for i := range items {
		email := strings.ToLower(strings.TrimSpace(items[i].Email))
		if a := p.accounts[email]; a != nil {
			oldProxy[email] = a.ProxyURL
		}
	}
	emails, batch, res, err := p.prepareImport(items, now)
	p.mu.Unlock()
	if err != nil {
		return nil, model.ImportResult{}, err
	}
	if err := p.st.UpsertAccounts(ctx, batch); err != nil {
		return nil, model.ImportResult{}, err
	}
	var closeOld []string
	closed := map[string]bool{}
	p.mu.Lock()
	for _, a := range batch {
		if p.accounts[a.Email] == nil {
			aa := a
			p.accounts[a.Email] = &aa
		}
	}
	// 写库期间检查和请求回报可能改过已有账号，所以在原对象上只合并导入的字段，不用副本整体替换
	for _, it := range items {
		a := p.accounts[it.Email]
		mergeImport(a, it, now)
		if it.ProxyURL != "" {
			delete(p.proxyErrs, it.Email)
			if old := oldProxy[it.Email]; old != "" && old != it.ProxyURL && !closed[old] {
				closed[old] = true
				closeOld = append(closeOld, old)
			}
		}
	}
	p.mu.Unlock()
	for _, old := range closeOld {
		p.closeExit(old)
	}
	return emails, res, nil
}

// prepareImport 校验条目，在账号副本上合并出要写入的整批账号，不改动账号池。调用方持有 p.mu。
func (p *Pool) prepareImport(items []model.ImportItem, now time.Time) ([]string, []model.Account, model.ImportResult, error) {
	var res model.ImportResult
	var emails []string
	var batch []model.Account
	index := map[string]int{}
	for i := range items {
		it := &items[i]
		it.Email = strings.ToLower(strings.TrimSpace(it.Email))
		it.ProxyURL = strings.TrimSpace(it.ProxyURL)
		if it.Email == "" {
			return nil, nil, res, fmt.Errorf("%w: 账号邮箱为空", model.ErrInvalid)
		}
		if it.ProxyURL != "" {
			if _, err := upstream.Dialer(it.ProxyURL); err != nil {
				return nil, nil, res, fmt.Errorf("%w：%s 的代理地址格式不对：%s", model.ErrInvalid, it.Email, err)
			}
		}
		j, seen := index[it.Email]
		if !seen {
			a := model.Account{Email: it.Email, Enabled: true, Status: model.StatusActive, CreatedAt: now, Weight: 1}
			if old := p.accounts[it.Email]; old != nil {
				a = *old
			} else if it.RefreshToken == "" {
				return nil, nil, res, fmt.Errorf("%w: 新账号 %s 缺少 refresh_token", model.ErrInvalid, it.Email)
			} else {
				res.Added++
			}
			j = len(batch)
			index[it.Email] = j
			emails, batch = append(emails, it.Email), append(batch, a)
		}
		mergeImport(&batch[j], *it, now)
	}
	// 一个出口只能绑定一个账号，防止两个号共用同一个 IP
	used := map[string]string{}
	for _, a := range p.accounts {
		if _, inBatch := index[a.Email]; inBatch {
			continue
		}
		if k := model.ProxyExitKey(a.ProxyURL); k != "" {
			used[k] = a.Email
		}
	}
	for _, a := range batch {
		k := model.ProxyExitKey(a.ProxyURL)
		if k == "" {
			continue
		}
		if other, ok := used[k]; ok && other != a.Email {
			return nil, nil, res, fmt.Errorf("%w：代理 %s 已绑定账号 %s，不能再给 %s 用",
				model.ErrInvalid, model.ProxyLabel(a.ProxyURL), other, a.Email)
		}
		used[k] = a.Email
	}
	res.Updated = len(items) - res.Added
	return emails, batch, res, nil
}

func mergeImport(a *model.Account, it model.ImportItem, now time.Time) {
	if it.RefreshToken != "" {
		a.RefreshToken = it.RefreshToken
	}
	if it.AccessToken != "" {
		a.AccessToken, a.AccessExpiry = it.AccessToken, it.AccessExpiry
	}
	if it.Note != "" {
		a.Note = it.Note
	}
	if it.ProxyURL != "" {
		a.ProxyURL = it.ProxyURL
	}
	a.UpdatedAt = now
}

// SetCurrent 把账号设为各分组的当前账号；额度数据里明确没有的分组（免费号的 3p）跳过。
// 各分组在一个事务里写入，成功后才生效。
func (p *Pool) SetCurrent(ctx context.Context, email string) error {
	p.persistMu.Lock()
	defer p.persistMu.Unlock()
	var groups []model.Group
	var details []string
	p.mu.Lock()
	a, ok := p.accounts[email]
	if !ok {
		p.mu.Unlock()
		return notFound(email)
	}
	for _, g := range model.Groups {
		old := p.current[g]
		if old == email || a.Quota != nil && a.Quota.Find(g) == nil {
			continue
		}
		d := fmt.Sprintf("%s：手动切到 %s", g.Label(), email)
		if old != "" {
			d += "（原为 " + old + "）"
		}
		groups, details = append(groups, g), append(details, d)
	}
	p.mu.Unlock()
	if len(groups) == 0 {
		return nil
	}
	if err := p.st.SetCurrent(ctx, groups, email); err != nil {
		return err
	}
	p.mu.Lock()
	for _, g := range groups {
		p.current[g] = email
	}
	p.mu.Unlock()
	for i, g := range groups {
		p.addEvent(model.EventSwitch, email, g, details[i])
	}
	return nil
}

// SetEnabled 启用或禁用账号；禁用的账号不参与轮换和后台检查。
func (p *Pool) SetEnabled(ctx context.Context, email string, enabled bool) error {
	var changed bool
	if err := p.update(email, func(a *model.Account) {
		changed = a.Enabled != enabled
		a.Enabled = enabled
	}); err != nil {
		return err
	}
	if changed {
		verb := "禁用"
		if enabled {
			verb = "启用"
		}
		p.addEvent(model.EventAccount, email, "", verb+"账号 "+email)
	}
	return nil
}

// SetProxy 设置或清除（空串）账号的出网代理：先校验格式和是否已被别的账号占用，再保存并关掉旧出口的空闲连接。
func (p *Pool) SetProxy(ctx context.Context, email, proxyURL string) error {
	proxyURL = strings.TrimSpace(proxyURL)
	if proxyURL != "" {
		if _, err := upstream.Dialer(proxyURL); err != nil {
			return fmt.Errorf("%w：代理地址格式不对：%s", model.ErrInvalid, err)
		}
	}
	p.mu.Lock()
	a, ok := p.accounts[email]
	if !ok {
		p.mu.Unlock()
		return notFound(email)
	}
	if k := model.ProxyExitKey(proxyURL); k != "" {
		for other, oa := range p.accounts {
			if other != email && model.ProxyExitKey(oa.ProxyURL) == k {
				label := model.ProxyLabel(proxyURL)
				p.mu.Unlock()
				return fmt.Errorf("%w：代理 %s 已绑定账号 %s", model.ErrInvalid, label, other)
			}
		}
	}
	old := a.ProxyURL
	if old == proxyURL {
		p.mu.Unlock()
		return nil
	}
	a.ProxyURL = proxyURL
	a.UpdatedAt = p.now()
	hadErr := p.proxyErrs[email] != ""
	delete(p.proxyErrs, email)
	p.mu.Unlock()
	if err := p.saveAccount(email); err != nil {
		return err
	}
	p.closeExit(old)
	detail := "清除账号 " + email + " 的代理"
	if proxyURL != "" {
		detail = fmt.Sprintf("账号 %s 的代理设为 %s", email, model.ProxyLabel(proxyURL))
	}
	if hadErr {
		detail += "（已清除代理故障标记）"
	}
	p.addEvent(model.EventAccount, email, "", detail)
	return nil
}

// SetLimits 设置账号的调度：优先级（越小越先）、最大并发（0 沿用全局）、权重、负载系数（0 按最大并发数）和路由开关。
// 超出允许范围返回 ErrInvalid，不改任何字段。
func (p *Pool) SetLimits(ctx context.Context, email string, limits model.AccountLimits) error {
	if limits.Priority < 0 || limits.Priority > maxPriority {
		return fmt.Errorf("%w：优先级要在 0 到 %d 之间", model.ErrInvalid, maxPriority)
	}
	if limits.MaxConcurrency < 0 || limits.MaxConcurrency > maxAccountConcurrency {
		return fmt.Errorf("%w：最大并发要在 0 到 %d 之间（0 表示跟随全局）", model.ErrInvalid, maxAccountConcurrency)
	}
	if limits.Weight < 1 || limits.Weight > maxWeight {
		return fmt.Errorf("%w：权重要在 1 到 %d 之间", model.ErrInvalid, maxWeight)
	}
	if limits.LoadFactor < 0 || limits.LoadFactor > maxLoadFactor || (limits.LoadFactor > 0 && limits.LoadFactor < 0.1) {
		return fmt.Errorf("%w：负载系数要么是 0（按最大并发数），要么在 0.1 到 %d 之间", model.ErrInvalid, maxLoadFactor)
	}
	var changed bool
	if err := p.update(email, func(a *model.Account) {
		changed = a.Priority != limits.Priority || a.MaxConcurrency != limits.MaxConcurrency ||
			a.Weight != limits.Weight || a.LoadFactor != limits.LoadFactor || a.RoutingOff != limits.RoutingOff
		a.Priority, a.MaxConcurrency, a.Weight, a.LoadFactor, a.RoutingOff =
			limits.Priority, limits.MaxConcurrency, limits.Weight, limits.LoadFactor, limits.RoutingOff
	}); err != nil {
		return err
	}
	if changed {
		concurrency := "跟随全局"
		if limits.MaxConcurrency > 0 {
			concurrency = fmt.Sprintf("最多 %d 个", limits.MaxConcurrency)
		}
		capacity := "按最大并发数"
		if limits.LoadFactor > 0 {
			capacity = fmt.Sprintf("按 %g 算", limits.LoadFactor)
		}
		routing := "可调度"
		if limits.RoutingOff {
			routing = "不参与路由"
		}
		p.addEvent(model.EventAccount, email, "",
			fmt.Sprintf("账号 %s 的调度设为：优先级 %d，最大并发%s，权重 %d，负载系数%s，%s",
				email, limits.Priority, concurrency, limits.Weight, capacity, routing))
	}
	return nil
}

// RemoveAccount 删除账号及其冷却；它是某分组的当前账号时清掉该分组的 current。
// 先删库再改内存：删库失败时账号原样保留，可以直接重试。
func (p *Pool) RemoveAccount(ctx context.Context, email string) error {
	// 全程持有 persistMu，避免并发的 saveAccount 把账号写回去
	p.persistMu.Lock()
	defer p.persistMu.Unlock()
	p.mu.Lock()
	a, ok := p.accounts[email]
	var oldProxy string
	if ok {
		oldProxy = a.ProxyURL
	}
	p.mu.Unlock()
	if !ok {
		return notFound(email)
	}
	if err := p.st.DeleteAccount(ctx, email); err != nil && !errors.Is(err, model.ErrNotFound) {
		return err
	}
	detail := "删除账号 " + email
	p.mu.Lock()
	delete(p.accounts, email)
	delete(p.failures, email)
	delete(p.proxyErrs, email)
	p.statusVer[email]++ // 不删除：同一邮箱马上重新添加时，删除前发起的检查不能写到新账号上
	delete(p.queued, email)
	for k := range p.cooldowns {
		if k.email == email {
			delete(p.cooldowns, k)
		}
	}
	for _, g := range model.Groups {
		if p.current[g] == email {
			delete(p.current, g)
			detail += "，" + g.Label() + "暂无当前账号"
		}
	}
	p.mu.Unlock()
	p.closeExit(oldProxy)
	p.addEvent(model.EventAccount, email, "", detail)
	return nil
}

// SetThreshold 设置换号阈值，范围 [0, 0.9]。
func (p *Pool) SetThreshold(ctx context.Context, v float64) error {
	if !validThreshold(v) {
		return fmt.Errorf("%w: 阈值必须在 0 到 0.9 之间，收到 %v", model.ErrInvalid, v)
	}
	p.mu.Lock()
	p.threshold = v
	p.mu.Unlock()
	return p.saveSetting(keyThreshold, func() string { return strconv.FormatFloat(p.threshold, 'f', -1, 64) })
}

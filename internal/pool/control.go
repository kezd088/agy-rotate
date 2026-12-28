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
func (p *Pool) AddAccount(ctx context.Context, tok model.OAuthToken, note string) (model.AccountView, error) {
	item := importItem{ImportItem: model.ImportItem{
		Email: tok.Email, RefreshToken: tok.RefreshToken,
		AccessToken: tok.AccessToken, AccessExpiry: tok.Expiry, Note: note,
	}}
	if err := p.checkPaid(ctx, &item); err != nil {
		return model.AccountView{}, err
	}
	emails, res, err := p.upsert(ctx, []importItem{item})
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
// 其余条目写入后立即返回，复查在后台串行进行，不会恢复 tos_suspended 的号。
func (p *Pool) Import(ctx context.Context, items []model.ImportItem) (model.ImportResult, error) {
	kept, skipped := p.filterPaid(ctx, items)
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
	p.goTask(func(ctx context.Context) { p.serial(ctx, jobs) })
	return res, nil
}

// importCheckParallel 是导入时同时检查订阅的账号数。
const importCheckParallel = 6

// filterPaid 按邮箱并发检查订阅，去掉非付费 Pro 和检查失败的账号，返回保留的条目和跳过原因。
// 同一邮箱只查一次，用它第一条带令牌的条目；查到的新令牌写回那一条。
func (p *Pool) filterPaid(ctx context.Context, input []model.ImportItem) ([]importItem, []model.ImportSkip) {
	items := make([]importItem, len(input))
	for i, it := range input {
		items[i].ImportItem = it
	}
	norm := func(e string) string { return strings.ToLower(strings.TrimSpace(e)) }
	hasToken := func(it importItem) bool { return it.RefreshToken != "" || it.AccessToken != "" }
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
	kept := make([]importItem, 0, len(items))
	for _, it := range items {
		if !bad[norm(it.Email)] {
			kept = append(kept, it)
		}
	}
	return kept, skipped
}

// importItem 持有待提交的导入字段。用池内授权检查订阅时记录来源，避免在检查期间
// 账号被删除或重新授权后，把原实例的授权写到新实例上。
type importItem struct {
	model.ImportItem
	source             *model.Account
	sourceRT, sourceAT string
}

func (it importItem) matches(a *model.Account) bool {
	return it.source == nil || a == it.source && a.RefreshToken == it.sourceRT && a.AccessToken == it.sourceAT
}

// checkPaid 确认条目对应的账号有付费订阅，试用版、免费号返回 ErrNotPaid。
// 换到的新令牌暂存在条目里，不能在整批提交前调用 Token 单独写回账号。
func (p *Pool) checkPaid(ctx context.Context, it *importItem) error {
	email := strings.ToLower(strings.TrimSpace(it.Email))
	if email == "" {
		return nil
	}
	now := p.now()
	at, expiry, rt := it.AccessToken, it.AccessExpiry, it.RefreshToken
	if rt == "" && (at == "" || expiry.Sub(now) <= tokenMinTTL) {
		p.mu.Lock()
		a := p.accounts[email]
		if a != nil {
			at, expiry, rt = a.AccessToken, a.AccessExpiry, a.RefreshToken
			it.source, it.sourceRT, it.sourceAT = a, rt, at
			it.AccessToken = ""
		}
		p.mu.Unlock()
		if a == nil {
			return nil // 新账号缺少授权，交给 upsert 按原规则报错
		}
	}
	if at == "" || expiry.Sub(now) <= tokenMinTTL {
		if rt == "" {
			return fmt.Errorf("%s 没有 refresh_token，需要重新授权", email)
		}
		tok, err := p.api.Refresh(ctx, rt)
		if err != nil {
			err = fmt.Errorf("刷新令牌失败：%w", err)
			if st, denied := model.StatusForError(err); denied && it.source != nil {
				// 只有上游拒绝池内已有授权时才需停用，导入文件里的无效授权不能影响原账号。
				if saveErr := p.rejectImportSource(*it, st, model.PublicMessage(err)); saveErr != nil {
					return errors.Join(err, saveErr)
				}
			}
			return err
		}
		at = tok.AccessToken
		it.AccessToken, it.AccessExpiry = tok.AccessToken, tok.Expiry
		if tok.RefreshToken != "" {
			it.RefreshToken = tok.RefreshToken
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

// rejectImportSource 与普通令牌刷新一样立即停用已被上游拒绝的账号。
// 必须在同一临界区确认实例和授权仍匹配，避免停用预检期间重建或重新授权的账号。
func (p *Pool) rejectImportSource(it importItem, st model.Status, detail string) error {
	p.persistMu.Lock()
	defer p.persistMu.Unlock()
	p.mu.Lock()
	email := it.source.Email
	a := p.accounts[email]
	if !it.matches(a) {
		p.mu.Unlock()
		return nil
	}
	changed := a.Status != st
	a.Status, a.StatusDetail, a.UpdatedAt = st, detail, p.now()
	p.statusVer[email]++
	delete(p.failures, email)
	snap := *a
	p.mu.Unlock()
	if err := p.st.UpsertAccount(context.Background(), snap); err != nil {
		return fmt.Errorf("保存账号状态失败：%w", err)
	}
	if changed {
		p.addEvent(model.EventStatus, email, "", fmt.Sprintf("%s 状态变为「%s」：%s", email, statusText(st), detail))
	}
	return nil
}

// upsert 规范化、校验并合并一批条目，按输入顺序返回去重后的邮箱。
// 与删除串行。校验或事务失败时不发布任何条目，也不计入新增、更新数。
func (p *Pool) upsert(ctx context.Context, items []importItem) ([]string, model.ImportResult, error) {
	if len(items) == 0 {
		return nil, model.ImportResult{}, nil
	}
	p.persistMu.Lock()
	defer p.persistMu.Unlock()
	now := p.now()
	p.mu.Lock()
	emails, batch, res, err := p.prepareImport(items, now)
	p.mu.Unlock()
	if err != nil {
		return nil, model.ImportResult{}, err
	}
	if err := p.st.UpsertAccounts(ctx, batch); err != nil {
		return nil, model.ImportResult{}, err
	}

	// 保存期间可能有检查或请求回报修改了旧账号。保留实例和并发更新，只合并导入字段。
	p.mu.Lock()
	for _, it := range items {
		if a := p.accounts[it.Email]; a != nil {
			if !it.matches(a) {
				// 保存期间已有新的刷新结果，后续 saveAccount 会写入最新快照。
				it.RefreshToken, it.AccessToken = "", ""
			}
			mergeImport(a, it.ImportItem, now)
		}
	}
	for _, a := range batch {
		if p.accounts[a.Email] == nil {
			p.accounts[a.Email] = &a
		}
	}
	p.mu.Unlock()
	return emails, res, nil
}

// prepareImport 在锁内以账号副本预演整批合并，同一邮箱只写一次，计数仍按输入条目计算。
func (p *Pool) prepareImport(items []importItem, now time.Time) ([]string, []model.Account, model.ImportResult, error) {
	var res model.ImportResult
	var emails []string
	var batch []model.Account
	index := make(map[string]int)
	for i := range items {
		it := &items[i]
		it.Email = strings.ToLower(strings.TrimSpace(it.Email))
		if it.Email == "" {
			return nil, nil, res, fmt.Errorf("%w: 账号邮箱为空", model.ErrInvalid)
		}
		if !it.matches(p.accounts[it.Email]) {
			return nil, nil, res, fmt.Errorf("%w: %s 的授权已变更，请重试导入", model.ErrConflict, it.Email)
		}
		j, seen := index[it.Email]
		if !seen {
			j = len(batch)
			index[it.Email] = j
			emails = append(emails, it.Email)
			if a := p.accounts[it.Email]; a != nil {
				batch = append(batch, *a)
			} else {
				if it.RefreshToken == "" {
					return nil, nil, res, fmt.Errorf("%w: 新账号 %s 缺少 refresh_token", model.ErrInvalid, it.Email)
				}
				batch = append(batch, model.Account{Email: it.Email, Enabled: true, Status: model.StatusActive, CreatedAt: now})
				res.Added++
			}
		}
		mergeImport(&batch[j], it.ImportItem, now)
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
	if now.After(a.UpdatedAt) {
		a.UpdatedAt = now
	}
}

// SetCurrent 把账号设为各分组的当前账号；额度数据里明确没有的分组（免费号的 3p）跳过。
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
	if err := p.commitCurrent(ctx, groups, email); err != nil {
		return err
	}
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

// RemoveAccount 删除账号及其冷却；它是某分组的当前账号时清掉该分组的 current。
func (p *Pool) RemoveAccount(ctx context.Context, email string) error {
	// 与导入、切换和账号快照写入串行。事务失败时保留原账号和全部关联状态。
	p.persistMu.Lock()
	defer p.persistMu.Unlock()
	p.mu.Lock()
	_, ok := p.accounts[email]
	p.mu.Unlock()
	if !ok {
		return notFound(email)
	}
	err := p.st.DeleteAccount(ctx, email)
	if err == nil {
		var cleared []model.Group
		p.mu.Lock()
		delete(p.accounts, email)
		delete(p.failures, email)
		delete(p.statusVer, email)
		delete(p.queued, email)
		for k := range p.cooldowns {
			if k.email == email {
				delete(p.cooldowns, k)
			}
		}
		for _, g := range model.Groups {
			if p.current[g] == email {
				delete(p.current, g)
				cleared = append(cleared, g)
			}
		}
		p.mu.Unlock()
		detail := "删除账号 " + email
		for _, g := range cleared {
			detail += "，" + g.Label() + "暂无当前账号"
		}
		p.addEvent(model.EventAccount, email, "", detail)
	}
	return err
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

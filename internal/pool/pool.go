// Package pool 是账号池：在内存里维护账号、冷却和每个分组的当前账号，按额度选号和换号，
// 刷新令牌与额度，并把状态写穿到 Store。锁内只改内存，网络 I/O 和 Store 写入都在锁外。
package pool

import (
	"container/list"
	"context"
	"fmt"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// Config 是账号池的参数，零值字段取默认值。
type Config struct {
	Threshold       float64          // 默认 0.10（设置表里有值时以设置表为准）
	QuotaInterval   time.Duration    // 后台额度刷新间隔，默认 30m
	AfterUseRefresh time.Duration    // 推理成功后同一账号最短刷新间隔，默认 60s
	RecheckInterval time.Duration    // validation_required/error 账号的自动复查间隔，默认 6h
	Now             func() time.Time // 测试注入，默认 time.Now

	AccountMaxConcurrent int                   // 每个账号同时承接的推理请求上限，两个额度分组合计，默认 2
	CheckConcurrency     int                   // 后台检查同时进行的账号数，默认 8
	ProxyRecheckInterval time.Duration         // 代理连不上的账号自动重试间隔，默认 2m
	ExitCloser           func(proxyURL string) // 账号代理改动或删除后关闭旧出口的连接池；可为 nil
}

const (
	defaultThreshold = 0.10
	maxThreshold     = 0.9
	tokenMinTTL      = 5 * time.Minute        // 缓存令牌剩余有效期低于它时刷新
	shortCooldown    = 60 * time.Second       // 429 没有等待提示时的冷却
	authCooldown     = 5 * time.Minute        // 强制刷新令牌后仍 401 的冷却
	maxCheckFailures = 3                      // 连续几次临时失败后把 active 改成 error
	checkGap         = 200 * time.Millisecond // 每个后台检查 worker 相邻两次检查之间的间隔
	tickInterval     = time.Minute
	pruneAge         = 14 * 24 * time.Hour
	eventLimit       = 200

	defaultAccountMaxConcurrent = 2
	defaultCheckConcurrency     = 8
	defaultProxyRecheckInterval = 2 * time.Minute

	maxAccountConcurrency = 100  // 账号自己的最大并发最多设到这么多
	maxPriority           = 999  // 账号优先级最多设到这么多
	maxWeight             = 1000 // 账号权重最多设到这么多
	maxLoadFactor         = 1000 // 负载系数最多设到这么多

	keyThreshold = "threshold"
)

type cdKey struct {
	email string
	group model.Group
}

// Pool 实现 model.Rotator 和 model.Controller。
type Pool struct {
	st  model.Store
	api model.GoogleAPI
	cfg Config
	log *slog.Logger
	gap time.Duration // 每个后台检查 worker 的间隔，测试里改成 0

	checkSlots chan struct{} // 全部后台检查批次共用的并发名额

	mu        sync.Mutex // 保护下面的内存状态，锁内不做 I/O
	accounts  map[string]*model.Account
	cooldowns map[cdKey]model.Cooldown
	current   map[model.Group]string
	lastUsed  map[model.Group]model.LastUse // 每组最近一次成功用的账号
	threshold float64
	failures  map[string]int         // 连续临时检查失败次数
	proxyErrs map[string]string      // 代理连不上的账号 → 错误说明；只暂不轮换，不改账号状态和启用开关
	statusVer map[string]int64       // 状态版本，状态真正变化时递增；检查结束时据此判断状态是否被别处改过
	checkSeq  int64                  // 检查的先后序号，检查开始和发出额度查询时各取一次
	quotaSeq  map[string]int64       // 写入当前额度的那次查询的序号；更早发出的查询晚返回时不能覆盖它
	queued    map[string]time.Time   // 推理成功后最近一次排队刷新额度的时间，用于去抖
	loads     map[string]accountLoad // 各账号在途请求数，只在内存里，重启归零
	loadSeq   int64
	waiters   list.List // 排队等槽的 *waiter，先来后到

	// persistMu 串行化 Store 写入：每次写入都在它之下重新取内存快照，
	// 所以并发写入时最后落盘的一定是最新状态。
	persistMu sync.Mutex

	tokens flight[string]   // 令牌刷新单飞
	checks flight[struct{}] // 额度刷新、Recheck 单飞

	taskMu    sync.Mutex // 保证 Run 退出后不再启动后台任务
	ctx       context.Context
	stop      context.CancelFunc
	tasks     sync.WaitGroup
	lastPrune time.Time // 只在 Run 的 goroutine 里读写
}

// New 从 Store 加载账号、冷却和设置。
func New(st model.Store, api model.GoogleAPI, cfg Config, log *slog.Logger) (*Pool, error) {
	if cfg.Threshold == 0 {
		cfg.Threshold = defaultThreshold
	}
	if cfg.QuotaInterval == 0 {
		cfg.QuotaInterval = 30 * time.Minute
	}
	if cfg.AfterUseRefresh == 0 {
		cfg.AfterUseRefresh = 60 * time.Second
	}
	if cfg.RecheckInterval == 0 {
		cfg.RecheckInterval = 6 * time.Hour
	}
	if cfg.AccountMaxConcurrent <= 0 {
		cfg.AccountMaxConcurrent = defaultAccountMaxConcurrent
	}
	if cfg.CheckConcurrency <= 0 {
		cfg.CheckConcurrency = defaultCheckConcurrency
	}
	if cfg.ProxyRecheckInterval == 0 {
		cfg.ProxyRecheckInterval = defaultProxyRecheckInterval
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	p := &Pool{
		st: st, api: api, cfg: cfg, log: log, gap: checkGap,
		accounts:  map[string]*model.Account{},
		cooldowns: map[cdKey]model.Cooldown{},
		current:   map[model.Group]string{},
		threshold: cfg.Threshold,
		failures:  map[string]int{},
		proxyErrs: map[string]string{},
		statusVer: map[string]int64{},
		quotaSeq:  map[string]int64{},
		queued:    map[string]time.Time{},
		loads:     map[string]accountLoad{},

		checkSlots: make(chan struct{}, cfg.CheckConcurrency),
	}
	p.ctx, p.stop = context.WithCancel(context.Background())

	ctx := context.Background()
	accs, err := st.ListAccounts(ctx)
	if err != nil {
		return nil, fmt.Errorf("读取账号：%w", err)
	}
	for _, a := range accs {
		p.accounts[a.Email] = &a
	}
	cds, err := st.ListCooldowns(ctx)
	if err != nil {
		return nil, fmt.Errorf("读取冷却：%w", err)
	}
	for _, c := range cds {
		p.cooldowns[cdKey{c.Email, c.Group}] = c
	}
	v, err := st.GetSetting(ctx, keyThreshold)
	if err != nil {
		return nil, fmt.Errorf("读取设置：%w", err)
	}
	if v != "" {
		f, err := strconv.ParseFloat(v, 64)
		if err != nil || !validThreshold(f) {
			log.Warn("忽略无效的阈值设置", "value", v)
		} else {
			p.threshold = f
		}
	}
	for _, g := range model.Groups {
		v, err := st.GetSetting(ctx, g.CurrentKey())
		if err != nil {
			return nil, fmt.Errorf("读取设置：%w", err)
		}
		if v != "" {
			p.current[g] = v
		}
	}
	if p.lastUsed, err = st.LastUses(ctx); err != nil {
		return nil, fmt.Errorf("读取最近用的账号：%w", err)
	}
	return p, nil
}

func validThreshold(v float64) bool { return v >= 0 && v <= maxThreshold }

func (p *Pool) now() time.Time { return p.cfg.Now() }

func notFound(email string) error { return fmt.Errorf("%w：%s", model.ErrNotFound, email) }

// goTask 在后台运行 fn；Run 退出后不再启动新任务。
func (p *Pool) goTask(fn func(ctx context.Context)) {
	p.taskMu.Lock()
	defer p.taskMu.Unlock()
	if p.ctx.Err() != nil {
		return
	}
	p.tasks.Go(func() { fn(p.ctx) })
}

// shutdown 取消并等待全部后台任务。
func (p *Pool) shutdown() {
	p.taskMu.Lock()
	p.stop()
	p.taskMu.Unlock()
	p.tasks.Wait()
}

// update 在锁内修改账号并写穿 Store。
func (p *Pool) update(email string, fn func(a *model.Account)) error {
	p.mu.Lock()
	a, ok := p.accounts[email]
	if ok {
		fn(a)
		a.UpdatedAt = p.now()
	}
	p.mu.Unlock()
	if !ok {
		return notFound(email)
	}
	return p.saveAccount(email)
}

// anyVer 表示 setStatus 不比较状态版本。
const anyVer = -1

// setStatus 设置账号状态（fn 可同时修改其他字段），状态真正变化时递增状态版本并写 status 事件。
// ver 不是 anyVer 时表示调用方是检查：检查开始后状态版本变过（状态被别处改了），整个检查结果都放弃，fn 也不执行。
// attrs 只附在事件日志里，不写入看板可见的 StatusDetail 和 Event.Detail。
func (p *Pool) setStatus(email string, st model.Status, detail string, fn func(a *model.Account), ver int64, attrs ...any) {
	var changed bool
	err := p.update(email, func(a *model.Account) {
		if ver != anyVer && p.statusVer[email] != ver {
			return
		}
		if fn != nil {
			fn(a)
		}
		if changed = a.Status != st; changed {
			p.statusVer[email]++
		}
		a.Status, a.StatusDetail = st, detail
		delete(p.failures, email)
	})
	if err != nil || !changed {
		return
	}
	msg := fmt.Sprintf("%s 状态变为「%s」", email, statusText(st))
	if detail != "" {
		msg += "：" + detail
	}
	p.addEvent(model.EventStatus, email, "", msg, attrs...)
}

// saveAccount 把账号的最新快照写入 Store；账号已从内存删除时跳过。
func (p *Pool) saveAccount(email string) error {
	p.persistMu.Lock()
	defer p.persistMu.Unlock()
	p.mu.Lock()
	a, ok := p.accounts[email]
	var snap model.Account
	if ok {
		snap = *a
	}
	p.mu.Unlock()
	if !ok {
		return nil
	}
	if err := p.st.UpsertAccount(context.Background(), snap); err != nil {
		p.log.Warn("写入账号失败", "email", email, "err", err)
		return err
	}
	return nil
}

// saveCooldown 把冷却的最新状态写入 Store；内存里已没有时删除。
func (p *Pool) saveCooldown(k cdKey) {
	p.persistMu.Lock()
	defer p.persistMu.Unlock()
	p.mu.Lock()
	c, ok := p.cooldowns[k]
	p.mu.Unlock()
	var err error
	if ok {
		err = p.st.PutCooldown(context.Background(), c)
	} else {
		err = p.st.DeleteCooldown(context.Background(), k.email, k.group)
	}
	if err != nil {
		p.log.Warn("写入冷却失败", "email", k.email, "group", k.group, "err", err)
	}
}

// saveSetting 把 read（锁内调用）读出的最新值写入设置表。
func (p *Pool) saveSetting(key string, read func() string) error {
	p.persistMu.Lock()
	defer p.persistMu.Unlock()
	p.mu.Lock()
	v := read()
	p.mu.Unlock()
	if err := p.st.SetSetting(context.Background(), key, v); err != nil {
		p.log.Warn("写入设置失败", "key", key, "err", err)
		return err
	}
	return nil
}

func (p *Pool) saveCurrent(g model.Group) error {
	return p.saveSetting(g.CurrentKey(), func() string { return p.current[g] })
}

// addEvent 写一条看板事件，同时记日志；attrs 只附在日志里，不写入看板事件。
func (p *Pool) addEvent(kind, email string, g model.Group, detail string, attrs ...any) {
	args := make([]any, 0, 2+len(attrs))
	args = append(args, "kind", kind)
	args = append(args, attrs...)
	p.log.Info(detail, args...)
	e := model.Event{Time: p.now(), Kind: kind, Email: email, Group: g, Detail: detail}
	if _, err := p.st.AddEvent(context.Background(), e); err != nil {
		p.log.Warn("写入事件失败", "kind", kind, "err", err)
	}
}

// closeExit 关闭旧代理出口的空闲连接（账号代理改动或删除后调用）。
func (p *Pool) closeExit(proxyURL string) {
	if proxyURL != "" && p.cfg.ExitCloser != nil {
		p.cfg.ExitCloser(proxyURL)
	}
}

// noteProxyError 把账号暂记为「代理连不上」：不改启用开关和账号状态，只是不参与轮换；
// 首次出现时记一条事件。没有配置账号级代理的账号（全局出口故障）不记，按普通网络错误处理。
func (p *Pool) noteProxyError(email string, err error) {
	msg := model.PublicMessage(err)
	var first bool
	var label string
	p.mu.Lock()
	if a, ok := p.accounts[email]; ok && a.ProxyURL != "" {
		first = p.proxyErrs[email] == ""
		p.proxyErrs[email] = msg
		label = model.ProxyLabel(a.ProxyURL)
	}
	p.mu.Unlock()
	if first {
		p.addEvent(model.EventError, email, "",
			fmt.Sprintf("%s 代理连不上（%s）：%s", email, label, msg), "err", msg)
	}
}

// clearProxyError 清除代理故障标记（代理恢复或探测通过后调用），首次恢复时记一条事件。
func (p *Pool) clearProxyError(email string) {
	var had bool
	var label string
	p.mu.Lock()
	if msg := p.proxyErrs[email]; msg != "" {
		delete(p.proxyErrs, email)
		had = true
		if a, ok := p.accounts[email]; ok {
			label = model.ProxyLabel(a.ProxyURL)
		}
	}
	p.mu.Unlock()
	if had {
		p.addEvent(model.EventStatus, email, "",
			fmt.Sprintf("%s 代理已恢复（%s），重新参与轮换", email, label))
	}
}

func statusText(s model.Status) string {
	switch s {
	case model.StatusActive:
		return "正常"
	case model.StatusValidationRequired:
		return "需要人工验证"
	case model.StatusTOSSuspended:
		return "因违反服务条款被停用"
	case model.StatusReauthRequired:
		return "需要重新授权"
	case model.StatusError:
		return "检查出错"
	}
	return string(s)
}

func pct(v float64) string { return fmt.Sprintf("%.0f%%", v*100) }

// fmtDur 把时长写成中文，例如 "45 秒"、"1 小时 2 分钟"、"3 天 4 小时"。
func fmtDur(d time.Duration) string {
	switch {
	case d < time.Minute:
		return fmt.Sprintf("%d 秒", int(d.Round(time.Second).Seconds()))
	case d < time.Hour:
		return fmt.Sprintf("%d 分钟", int(d.Round(time.Minute).Minutes()))
	case d < 24*time.Hour:
		d = d.Round(time.Minute)
		if m := int(d.Minutes()) % 60; m != 0 {
			return fmt.Sprintf("%d 小时 %d 分钟", int(d.Hours()), m)
		}
		return fmt.Sprintf("%d 小时", int(d.Hours()))
	}
	d = d.Round(time.Hour)
	if h := int(d.Hours()) % 24; h != 0 {
		return fmt.Sprintf("%d 天 %d 小时", int(d.Hours())/24, h)
	}
	return fmt.Sprintf("%d 天", int(d.Hours())/24)
}

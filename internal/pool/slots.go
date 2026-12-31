package pool

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

const (
	slotRetry    = time.Second     // 排队期间重新选号的间隔：冷却到期、账号恢复不会触发槽位交接
	slotWaitWarn = 5 * time.Second // 排队超过它时打一条 warn
)

// accountLoad 是一个账号正在承接的请求。并发上限只管推理请求（两个额度分组合计）；
// 非推理请求单独计数，只用来把它们分散开。
type accountLoad struct {
	infer int
	other int
	seq   int64 // 最近一次被 Acquire 选中的先后序号
}

// waiter 是一个排队等槽的 Acquire。email 由释放槽位的一方在 p.mu 下写入，写入时槽已经替它占好。
type waiter struct {
	group model.Group
	skip  map[string]bool
	email string
	ready chan struct{}
}

// Acquire 在全池里选当前最空闲的可用账号并占用一个并发槽，见 model.SlotRotator。
// 可用账号都满槽时排队等待；一个可用账号都没有时立即返回 ErrNoAccount。
// 非推理请求（group 为空）不受上限约束，也不排队。它不读也不改 current。
func (p *Pool) Acquire(ctx context.Context, group model.Group, exclude []string) (model.Lease, func(), error) {
	skip := make(map[string]bool, len(exclude))
	for _, e := range exclude {
		skip[e] = true
	}
	var tempErr error // 最近一次取令牌的临时错误
	for {
		email, err := p.takeSlot(ctx, group, skip)
		if err != nil {
			if tempErr != nil && errors.Is(err, model.ErrNoAccount) {
				err = fmt.Errorf("所有候选账号取令牌都失败：%w", tempErr)
			}
			return model.Lease{}, nil, err
		}
		release := p.releaser(email, group)
		tok, err := p.Token(ctx, email, false)
		if ctxErr := ctx.Err(); ctxErr != nil {
			release()
			return model.Lease{}, nil, ctxErr
		}
		if err == nil {
			// 等待刷新期间账号可能已被冷却、禁用或耗尽
			project, proxyURL, unusable := p.leaseAccount(email, group, p.now())
			if unusable == nil {
				return model.Lease{Email: email, AccessToken: tok, Project: project, ProxyURL: proxyURL}, release, nil
			}
		} else if _, ok := model.StatusForError(err); !ok {
			tempErr = err
		}
		release()
		skip[email] = true
	}
}

// AcquireFor 占用指定账号的一个并发槽并返回它的令牌，供会话粘性使用。
// 账号可用但已满槽时返回 ErrAccountBusy，不排队。
func (p *Pool) AcquireFor(ctx context.Context, email string, group model.Group) (model.Lease, func(), error) {
	if err := ctx.Err(); err != nil {
		return model.Lease{}, nil, err
	}
	p.mu.Lock()
	_, err := p.leasable(email, group, p.now())
	if err == nil && p.full(email, group) {
		err = model.ErrAccountBusy
	}
	if err == nil {
		p.occupy(email, group)
	}
	p.mu.Unlock()
	if err != nil {
		return model.Lease{}, nil, err
	}
	release := p.releaser(email, group)
	l, err := p.leaseToken(ctx, email, group)
	if err != nil {
		release()
		return model.Lease{}, nil, err
	}
	return l, release, nil
}

// takeSlot 选号并占槽，返回账号邮箱。可用账号都满槽时排队：槽位释放时按先来后到直接交接，
// 另外每 slotRetry 重选一次，用来发现新变为可用的账号，或可用账号已全部消失。
func (p *Pool) takeSlot(ctx context.Context, group model.Group, skip map[string]bool) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	p.mu.Lock()
	email, usable := p.idlest(group, skip, p.now())
	if email != "" {
		p.occupy(email, group)
	}
	if email != "" || !usable {
		p.mu.Unlock()
		if email == "" {
			return "", model.ErrNoAccount
		}
		return email, nil
	}
	w := &waiter{group: group, skip: skip, ready: make(chan struct{})}
	el := p.waiters.PushBack(w)
	p.mu.Unlock()

	start, warned := time.Now(), false
	t := time.NewTicker(slotRetry)
	defer t.Stop()
	for {
		select {
		case <-w.ready:
		case <-ctx.Done():
		case <-t.C:
		}
		p.mu.Lock()
		if w.email != "" { // 已交接：即使 ctx 同时取消也由调用方负责释放
			p.mu.Unlock()
			return w.email, nil
		}
		err := ctx.Err()
		if err == nil {
			if email, usable = p.idlest(group, skip, p.now()); email != "" {
				p.occupy(email, group)
			} else if !usable {
				err = model.ErrNoAccount
			}
		}
		if email != "" || err != nil {
			p.waiters.Remove(el)
		}
		queued := p.waiters.Len()
		p.mu.Unlock()
		if email != "" || err != nil {
			return email, err
		}
		if waited := time.Since(start); !warned && waited >= slotWaitWarn {
			warned = true
			p.log.Warn("可用账号都已满槽，选号仍在排队", "group", group, "waited", waited.Round(time.Millisecond), "queued", queued)
		}
	}
}

// candidate 是一个有空槽的可用账号，before 定义挑选顺序。
type candidate struct {
	email    string
	priority int     // 越小越先
	low      bool    // 剩余额度不高于阈值，只在没有更好的空闲账号时使用
	load     float64 // 占满这一份的预计占用 = (在途 + 1) / 有效容量；容量含最大并发、负载系数、权重
	rem      float64
	lastUsed time.Time
	seq      int64
}

func (c candidate) before(o candidate) bool {
	if c.low != o.low {
		return o.low
	}
	return cmp.Or(
		cmp.Compare(c.priority, o.priority),
		cmp.Compare(c.load, o.load), // 按下一次请求的占用比例比：权重大、容量大的号在途更多之前都先被选中
		cmp.Compare(o.rem, c.rem),
		c.lastUsed.Compare(o.lastUsed),
		cmp.Compare(c.seq, o.seq),
		strings.Compare(c.email, o.email),
	) < 0
}

// idlest 选出最空闲的可用账号；usable 表示存在可用账号（可能都已满槽）。调用方持有 p.mu。
func (p *Pool) idlest(g model.Group, skip map[string]bool, now time.Time) (email string, usable bool) {
	var best candidate
	for _, a := range p.accounts {
		l := p.loads[a.Email]
		c := candidate{email: a.Email, priority: a.Priority, seq: l.seq}
		if g == "" {
			// 非推理请求不消耗分组额度，不看额度和冷却
			if p.blocked(a.Email, skip) != "" {
				continue
			}
			c.load = float64(l.infer + l.other + 1)
		} else {
			rem, why := p.eligible(a.Email, g, skip, now)
			if why != "" {
				continue
			}
			c.load, c.rem, c.low, c.lastUsed = float64(l.infer+1)/p.capacityOf(a), rem, rem <= p.threshold, a.LastUsedAt
		}
		usable = true
		if p.full(a.Email, g) {
			continue
		}
		if best.email == "" || c.before(best) {
			best = c
		}
	}
	return best.email, usable
}

// full 表示账号的推理并发已到上限；非推理请求不受限。调用方持有 p.mu。
func (p *Pool) full(email string, g model.Group) bool {
	return g != "" && p.loads[email].infer >= p.limitOf(email)
}

// limitOf 返回账号实际生效的推理并发上限：账号自己设了就用自己的，否则用全局默认。调用方持有 p.mu。
func (p *Pool) limitOf(email string) int {
	if a := p.accounts[email]; a != nil && a.MaxConcurrency > 0 {
		return a.MaxConcurrency
	}
	return p.cfg.AccountMaxConcurrent
}

// weightOf 返回账号的调度权重：没设（0）按 1 算。
func weightOf(a *model.Account) int {
	if a.Weight > 0 {
		return a.Weight
	}
	return 1
}

// capacityOf 返回选号时的有效容量：负载系数（设了的话）或生效的并发上限，再乘权重。
// 它只用来比较谁更空，不改变硬上限（full 仍看 limitOf）。调用方持有 p.mu。
func (p *Pool) capacityOf(a *model.Account) float64 {
	capacity := float64(p.limitOf(a.Email))
	if a.LoadFactor > 0 {
		capacity = a.LoadFactor
	}
	if capacity <= 0 {
		capacity = 1
	}
	return capacity * float64(weightOf(a))
}

// occupy 占用一个槽，调用方持有 p.mu 并已确认没有满槽。
func (p *Pool) occupy(email string, g model.Group) {
	l := p.loads[email]
	if g == "" {
		l.other++
	} else {
		l.infer++
	}
	p.loadSeq++
	l.seq = p.loadSeq
	p.loads[email] = l
}

// releaser 返回释放函数，重复调用只生效一次。
func (p *Pool) releaser(email string, g model.Group) func() {
	return sync.OnceFunc(func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		l := p.loads[email]
		if g == "" {
			l.other--
			p.loads[email] = l
			return
		}
		l.infer--
		p.loads[email] = l
		// 空出的槽直接交给最早的、能用这个账号的排队者，不唤醒其他人重新抢
		now := p.now()
		for el := p.waiters.Front(); el != nil; el = el.Next() {
			w := el.Value.(*waiter)
			if _, why := p.eligible(email, w.group, w.skip, now); why != "" {
				continue
			}
			p.occupy(email, w.group)
			w.email = email
			p.waiters.Remove(el)
			close(w.ready)
			return
		}
	})
}

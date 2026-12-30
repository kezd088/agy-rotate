// Package lease 为远程网关请求提供会话级账号粘性。
package lease

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

type identityKey struct{}

// Identity 是中心网关识别一个远程会话所需的机器和 session ID。
type Identity struct {
	MachineID string
	SessionID string
}

// WithIdentity 将远程请求身份放入 context。没有身份的请求沿用原有轮换逻辑。
func WithIdentity(ctx context.Context, id Identity) context.Context {
	return context.WithValue(ctx, identityKey{}, id)
}

func identityFrom(ctx context.Context) (Identity, bool) {
	id, ok := ctx.Value(identityKey{}).(Identity)
	return id, ok && id.MachineID != "" && id.SessionID != ""
}

// AccountLeaser 是 pool.Pool 提供的指定账号租约接口。
type AccountLeaser interface {
	LeaseFor(context.Context, string, model.Group) (model.Lease, error)
}

// SlotLeaser 是 AccountLeaser 的可选扩展，由 pool.Pool 提供：返回指定账号租约的同时占用它的一个并发槽。
// 账号可用但已满槽时返回 model.ErrAccountBusy。
type SlotLeaser interface {
	AcquireFor(context.Context, string, model.Group) (model.Lease, func(), error)
}

// SessionStore 是可选的远程会话持久化接口。持久化失败不会阻断请求。
type SessionStore interface {
	GetGatewaySession(context.Context, string, string, model.Group) (model.GatewaySession, error)
	UpsertGatewaySession(context.Context, model.GatewaySession) error
	ReleaseGatewaySession(context.Context, string, string, model.Group, time.Time) error
}

type Config struct {
	Base     model.Rotator
	Accounts AccountLeaser
	Store    SessionStore
	Idle     time.Duration
	Now      func() time.Time
	Log      *slog.Logger
}

type key struct {
	machine, session string
	group            model.Group
}

type entry struct {
	email      string
	createdAt  time.Time
	lastSeenAt time.Time
	requests   int64
}

// Scheduler 实现 model.Rotator。普通本机请求不携带身份，直接委托 Base。
type Scheduler struct {
	base     model.Rotator
	accounts AccountLeaser
	store    SessionStore
	idle     time.Duration
	now      func() time.Time
	log      *slog.Logger
	mu       sync.Mutex
	entries  map[key]entry

	// persistMu 串行化会话落盘：每次写入都在它之下重新取内存里的最新绑定，
	// 所以并发写入时最后落盘的一定是最新状态。需要同时持有时先拿它再拿 mu。
	persistMu sync.Mutex
}

var (
	_ model.Rotator     = (*Scheduler)(nil)
	_ model.SlotRotator = (*Scheduler)(nil)
)

func New(cfg Config) (*Scheduler, error) {
	if cfg.Base == nil {
		return nil, fmt.Errorf("lease: 缺少基础账号池")
	}
	if cfg.Idle <= 0 {
		cfg.Idle = 30 * time.Minute
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.DiscardHandler)
	}
	return &Scheduler{base: cfg.Base, accounts: cfg.Accounts, store: cfg.Store, idle: cfg.Idle,
		now: cfg.Now, log: cfg.Log, entries: make(map[key]entry)}, nil
}

// Pick 按会话粘性选号，不占并发槽。
func (s *Scheduler) Pick(ctx context.Context, group model.Group, exclude []string) (model.Lease, error) {
	l, _, err := s.assign(ctx, group, exclude, false)
	return l, err
}

// Acquire 按会话粘性选号并占用一个并发槽，见 model.SlotRotator。
// 基础池或账号接口不支持占槽时，对应的那一步退回不占槽的旧接口。
func (s *Scheduler) Acquire(ctx context.Context, group model.Group, exclude []string) (model.Lease, func(), error) {
	return s.assign(ctx, group, exclude, true)
}

// fromBase 从基础池选号。成功时 release 一定不为 nil；ctx 已取消时不留下占用的槽。
func (s *Scheduler) fromBase(ctx context.Context, group model.Group, exclude []string, slot bool) (l model.Lease, release func(), err error) {
	if base, ok := s.base.(model.SlotRotator); ok && slot {
		l, release, err = base.Acquire(ctx, group, exclude)
	} else {
		l, err = s.base.Pick(ctx, group, exclude)
	}
	return settle(ctx, l, release, err)
}

// fromBound 取会话绑定账号的租约，约定同 fromBase。
func (s *Scheduler) fromBound(ctx context.Context, email string, group model.Group, slot bool) (l model.Lease, release func(), err error) {
	if accounts, ok := s.accounts.(SlotLeaser); ok && slot {
		l, release, err = accounts.AcquireFor(ctx, email, group)
	} else {
		l, err = s.accounts.LeaseFor(ctx, email, group)
	}
	return settle(ctx, l, release, err)
}

func settle(ctx context.Context, l model.Lease, release func(), err error) (model.Lease, func(), error) {
	if release == nil {
		release = func() {}
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		if err == nil {
			release()
		}
		return model.Lease{}, nil, ctxErr
	}
	if err != nil {
		return model.Lease{}, nil, err
	}
	return l, release, nil
}

// assign 是 Pick 和 Acquire 的共同流程，slot 表示是否占槽。绑定账号可用但满槽时，
// 本次溢流到基础池选出的账号，会话绑定不变。
func (s *Scheduler) assign(ctx context.Context, group model.Group, exclude []string, slot bool) (model.Lease, func(), error) {
	if err := ctx.Err(); err != nil {
		return model.Lease{}, nil, err
	}
	id, ok := identityFrom(ctx)
	if !ok || group == "" {
		return s.fromBase(ctx, group, exclude, slot)
	}
	now := s.now()
	k := key{machine: id.MachineID, session: id.SessionID, group: group}
	excluded := make(map[string]struct{}, len(exclude))
	for _, e := range exclude {
		excluded[e] = struct{}{}
	}

	s.mu.Lock()
	s.expireLocked(now)
	e, has := s.entries[k]
	if has {
		// 先续期再取令牌：取令牌较慢时，别的会话触发的过期清理不能把它删掉。
		e.lastSeenAt = now
		s.entries[k] = e
	}
	s.mu.Unlock()
	if has {
		if _, skip := excluded[e.email]; !skip && s.accounts != nil {
			l, release, err := s.fromBound(ctx, e.email, group, slot)
			if ctxErr := ctx.Err(); err != nil && ctxErr != nil {
				return model.Lease{}, nil, ctxErr
			}
			if err == nil {
				s.touch(id, group, e, now)
				return l, release, nil
			}
			if !errors.Is(err, model.ErrAccountBusy) {
				s.releaseKey(k, e.email)
			}
		} else if !skip {
			// 没有指定账号接口时仍尝试基础池，避免破坏自定义 Rotator。
			l, release, err := s.fromBase(ctx, group, exclude, slot)
			if ctxErr := ctx.Err(); err != nil && ctxErr != nil {
				return model.Lease{}, nil, ctxErr
			}
			if err == nil && l.Email == e.email {
				s.touch(id, group, e, now)
				return l, release, nil
			}
			if err == nil {
				release()
			}
			s.releaseKey(k, e.email)
		}
	}

	l, release, err := s.fromBase(ctx, group, exclude, slot)
	if err != nil {
		return model.Lease{}, nil, err
	}
	now = s.now() // 可能排过队
	s.mu.Lock()
	cur, exists := s.entries[k]
	_, failed := excluded[cur.email]
	if exists && !failed {
		// 绑定仍然有效：选中的就是它、本次是溢流，或同一会话的并发请求刚绑定了别的账号
		cur.lastSeenAt = now
		cur.requests++
		s.entries[k] = cur
	} else {
		s.entries[k] = entry{email: l.Email, createdAt: now, lastSeenAt: now, requests: 1}
	}
	s.mu.Unlock()
	s.persist(k)
	return l, release, nil
}

func (s *Scheduler) Token(ctx context.Context, email string, force bool) (string, error) {
	return s.base.Token(ctx, email, force)
}

func (s *Scheduler) Report(ctx context.Context, at model.Attempt) bool {
	switchAccount := s.base.Report(ctx, at)
	id, ok := identityFrom(ctx)
	if !ok || at.Group == "" {
		return switchAccount
	}
	k := key{machine: id.MachineID, session: id.SessionID, group: at.Group}
	now := s.now()
	if switchAccount {
		s.mu.Lock()
		e, exists := s.entries[k]
		if exists && e.email == at.Email {
			delete(s.entries, k)
		}
		s.mu.Unlock()
		if exists && e.email == at.Email {
			s.persist(k)
		}
	} else {
		s.mu.Lock()
		e, exists := s.entries[k]
		updated := exists && e.email == at.Email
		if updated {
			e.lastSeenAt = now
			s.entries[k] = e
		}
		s.mu.Unlock()
		if updated {
			s.persist(k)
		}
	}
	return switchAccount
}

// Release 立即释放远程会话的某个额度组租约。
func (s *Scheduler) Release(machineID, sessionID string, group model.Group) {
	if machineID == "" || sessionID == "" || group == "" {
		return
	}
	s.releaseKey(key{machine: machineID, session: sessionID, group: group}, "")
}

// ReleaseMachine 立即清除该机器在内存中的全部会话租约。
func (s *Scheduler) ReleaseMachine(machineID string) {
	if machineID == "" {
		return
	}
	s.mu.Lock()
	for k := range s.entries {
		if k.machine == machineID {
			delete(s.entries, k)
		}
	}
	s.mu.Unlock()
}

func (s *Scheduler) touch(id Identity, group model.Group, e entry, now time.Time) {
	k := key{machine: id.MachineID, session: id.SessionID, group: group}
	s.mu.Lock()
	cur, exists := s.entries[k]
	if !exists || cur.email != e.email {
		s.mu.Unlock()
		return
	}
	cur.lastSeenAt = now
	cur.requests++
	s.entries[k] = cur
	s.mu.Unlock()
	s.persist(k)
}

// releaseKey 释放指定租约；email 非空时仅在当前绑定仍是该账号时才删除，避免延迟失败误删新绑定。
func (s *Scheduler) releaseKey(k key, email string) {
	s.mu.Lock()
	cur, ok := s.entries[k]
	released := ok && (email == "" || cur.email == email)
	if released {
		delete(s.entries, k)
	}
	s.mu.Unlock()
	if released {
		s.persist(k)
	}
}

func (s *Scheduler) expireLocked(now time.Time) {
	for k, e := range s.entries {
		if now.Sub(e.lastSeenAt) > s.idle {
			delete(s.entries, k)
		}
	}
}

// persist 把会话的最新绑定写入 Store；内存里已经没有这个会话时记为已释放。
func (s *Scheduler) persist(k key) {
	if s.store == nil {
		return
	}
	s.persistMu.Lock()
	defer s.persistMu.Unlock()
	s.mu.Lock()
	e, ok := s.entries[k]
	s.mu.Unlock()
	var err error
	if ok {
		err = s.store.UpsertGatewaySession(context.Background(), model.GatewaySession{
			MachineID: k.machine, SessionID: k.session, Group: k.group, Email: e.email,
			CreatedAt: e.createdAt, LastSeenAt: e.lastSeenAt, RequestCount: e.requests})
	} else {
		err = s.store.ReleaseGatewaySession(context.Background(), k.machine, k.session, k.group, s.now())
	}
	if err != nil {
		s.log.Warn("lease: 持久化会话失败", "machine", k.machine, "released", !ok, "err", err)
	}
}

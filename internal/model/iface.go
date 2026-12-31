package model

import (
	"context"
	"time"
)

// Store 是持久化接口，由 internal/store 用 SQLite 实现。所有方法并发安全。
type Store interface {
	ListAccounts(ctx context.Context) ([]Account, error)
	// GetAccount 找不到时返回 ErrNotFound。
	GetAccount(ctx context.Context, email string) (Account, error)
	// UpsertAccount 按 Email 整行写入（包括令牌和 Quota）。
	UpsertAccount(ctx context.Context, a Account) error
	// UpsertAccounts 在同一事务里写入整批账号。
	UpsertAccounts(ctx context.Context, accounts []Account) error
	// DeleteAccount 在同一事务中删除账号、冷却记录和指向该账号的当前分组设置；不存在时返回 ErrNotFound。
	DeleteAccount(ctx context.Context, email string) error

	ListCooldowns(ctx context.Context) ([]Cooldown, error)
	// PutCooldown 按 (Email, Group) 覆盖写入。
	PutCooldown(ctx context.Context, c Cooldown) error
	DeleteCooldown(ctx context.Context, email string, g Group) error

	// AddEvent 忽略 e.ID，返回新 ID。
	AddEvent(ctx context.Context, e Event) (int64, error)
	// RecentEvents 按时间倒序返回最近 limit 条。
	RecentEvents(ctx context.Context, limit int) ([]Event, error)

	AddRequest(ctx context.Context, r RequestLog) error
	// RequestCounts 统计 since 之后每个账号的请求数，key 为 Email。
	RequestCounts(ctx context.Context, since time.Time) (map[string]RequestCount, error)
	// LastUses 返回每个分组最近一次成功的请求用的账号。
	LastUses(ctx context.Context) (map[Group]LastUse, error)
	// Prune 删除 before 之前的请求记录、调用记录和事件。
	Prune(ctx context.Context, before time.Time) error

	// AddKeyUsage 把一个 Key 的用量增量累加到对应 (KeyID, Day, Model) 行。
	AddKeyUsage(ctx context.Context, u KeyUsage) error
	// ListKeyUsage 返回全部 Key 用量累计行。
	ListKeyUsage(ctx context.Context) ([]KeyUsage, error)
	// AddCall 忽略 c.ID。
	AddCall(ctx context.Context, c Call) error
	// ListCalls 按时间倒序返回符合条件的调用，和总数。
	ListCalls(ctx context.Context, f CallFilter) (CallPage, error)
	// CallHours 返回 since 到 until 每小时的调用，没有调用的小时也有一条；早于第一条记录的小时不返回。
	CallHours(ctx context.Context, since, until time.Time) ([]CallHour, error)

	// GetSetting 不存在时返回 ""、nil。
	GetSetting(ctx context.Context, key string) (string, error)
	SetSetting(ctx context.Context, key, value string) error
	// SetCurrent 在一个事务中设置所有指定分组的当前账号。
	SetCurrent(ctx context.Context, groups []Group, email string) error

	Close() error
}

// GoogleAPI 是账号池调用的 Google 接口，由 internal/googleapi 实现。
// 上游返回非 2xx 时，错误一律是 *APIError。
type GoogleAPI interface {
	// Refresh 用 refresh_token 换新的 access token。refresh_token 失效时返回 Reason 为 "invalid_grant" 的 *APIError。
	Refresh(ctx context.Context, refreshToken string) (OAuthToken, error)
	LoadCodeAssist(ctx context.Context, accessToken string) (CodeAssist, error)
	QuotaSummary(ctx context.Context, accessToken, project string) (Quota, error)
}

// OAuthFlow 是看板“添加账号”用到的授权码流程，由 internal/googleapi 实现。
type OAuthFlow interface {
	// AuthCodeURL 生成授权链接（PKCE S256、access_type=offline、prompt=consent）。
	AuthCodeURL(state, verifier, redirectURI, loginHint string) string
	// Exchange 用授权码换令牌，返回的 Email 来自 id_token。
	Exchange(ctx context.Context, code, verifier, redirectURI string) (OAuthToken, error)
}

// Rotator 是代理依赖的账号池接口，由 internal/pool 实现。
type Rotator interface {
	// Pick 为一次上游尝试挑账号并返回可用的 access token。
	// group 为空表示非推理请求，返回 Gemini 组的当前账号。
	// exclude 是同一个下游请求里已经试过的账号。没有可用账号时返回 ErrNoAccount。
	Pick(ctx context.Context, group Group, exclude []string) (Lease, error)
	// Token 返回账号的 access token；force 为 true 时强制刷新（上游返回 401 后调用）。
	Token(ctx context.Context, email string, force bool) (string, error)
	// Report 回报一次上游尝试的结果。返回 true 表示失败出在账号本身（额度用尽、
	// 被要求验证、被停用、令牌失效），代理应换一个账号重放；容量不足等全局问题返回 false。
	Report(ctx context.Context, a Attempt) (switchAccount bool)
}

// SlotRotator 是 Rotator 的可选扩展：选号的同时占用账号的一个并发槽。
type SlotRotator interface {
	// Acquire 选号并占用该账号一个并发槽，exclude 的含义与 Pick 相同。
	// group 为空表示非推理请求：同样分给最空闲的账号，但不受并发上限约束，也不排队。
	// 成功时 release 不为 nil，这次尝试彻底结束后必须且只能调用一次；失败时不占槽，release 为 nil。
	// 有可用账号但都满槽时等待到有空槽或 ctx 取消；没有可用账号时立即返回 ErrNoAccount。
	Acquire(ctx context.Context, group Group, exclude []string) (l Lease, release func(), err error)
}

// Controller 是看板依赖的账号池接口，由 internal/pool 实现。
type Controller interface {
	State(ctx context.Context) (State, error)
	// RefreshQuota 立即刷新一个账号的额度。
	RefreshQuota(ctx context.Context, email string) error
	// RefreshAll 在后台并行刷新全部启用账号的额度，立即返回。
	RefreshAll(ctx context.Context) error
	// Recheck 重新调用 loadCodeAssist 和额度接口，可能改变账号状态（例如验证完成后恢复 active）。
	Recheck(ctx context.Context, email string) error
	// SetCurrent 把账号设为所有分组的当前账号。只影响 Rotator.Pick，SlotRotator.Acquire 不看当前账号。
	SetCurrent(ctx context.Context, email string) error
	SetEnabled(ctx context.Context, email string, enabled bool) error
	RemoveAccount(ctx context.Context, email string) error
	// AddAccount 用授权得到的令牌新增或更新账号，并同步做一次 Recheck。proxyURL 非空时绑定为该账号的出网代理。
	AddAccount(ctx context.Context, tok OAuthToken, note, proxyURL string) (AccountView, error)
	// SetProxy 设置或清除（空串）账号的出网代理。格式不对、代理已被别的账号占用时返回 ErrInvalid。
	SetProxy(ctx context.Context, email, proxyURL string) error
	// SetLimits 设置账号的调度优先级和最大并发；优先级越小越先被选中，最大并发 0 表示用全局上限。
	// 超出范围时返回 ErrInvalid。
	SetLimits(ctx context.Context, email string, priority, maxConcurrency int) error
	// Import 批量新增或更新账号，Recheck 在后台进行。
	Import(ctx context.Context, items []ImportItem) (ImportResult, error)
	// SetThreshold 设置换号阈值，范围 [0, 0.9]。
	SetThreshold(ctx context.Context, v float64) error
}

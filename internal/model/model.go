// Package model 定义各模块共享的数据类型与接口：账号、额度、冷却、事件，
// 以及代理、看板依赖的账号池接口。这里只放类型和纯函数，不做 I/O。
package model

import (
	"errors"
	"strings"
	"time"
)

// Status 是账号的可用状态。只有 StatusActive 的账号参与轮换。
type Status string

const (
	StatusActive             Status = "active"              // 正常可用
	StatusValidationRequired Status = "validation_required" // Google 要求人工验证（手机扫码、自拍）
	StatusTOSSuspended       Status = "tos_suspended"       // 因违反服务条款被停用
	StatusReauthRequired     Status = "reauth_required"     // refresh_token 失效（invalid_grant），需要重新授权
	StatusError              Status = "error"               // 最近一次检查失败（网络、未知错误），会自动重试
)

// Label 返回状态的中文短名，CLI 和看板共用（前端 app.js 里有同样的一份）。
func (s Status) Label() string {
	switch s {
	case StatusActive:
		return "可用"
	case StatusValidationRequired:
		return "需验证"
	case StatusTOSSuspended:
		return "被谷歌停用"
	case StatusReauthRequired:
		return "需重新授权"
	case StatusError:
		return "检查失败"
	}
	return string(s)
}

// Group 是额度分组。Pro 号的额度按组独立计算，每组有 5h 和 weekly 两个窗口。
type Group string

const (
	GroupGemini Group = "gemini" // "Gemini Models"：bucketId 前缀 gemini-
	Group3P     Group = "3p"     // "Claude and GPT models"：bucketId 前缀 3p-
)

// Groups 是看板和轮换逻辑处理的全部分组，按展示顺序排列。
var Groups = []Group{GroupGemini, Group3P}

// CurrentKey 是分组当前账号在设置表里的 key，例如 current.gemini。
func (g Group) CurrentKey() string { return "current." + string(g) }

// Label 返回分组的中文名，例如 "Gemini 组"。
func (g Group) Label() string {
	switch g {
	case GroupGemini:
		return "Gemini 组"
	case Group3P:
		return "Claude/GPT 组"
	}
	return string(g) + " 组"
}

// Bucket 是一个额度窗口。
type Bucket struct {
	BucketID  string    `json:"bucketId"`           // 例如 gemini-5h、3p-weekly
	Window    string    `json:"window"`             // 5h 或 weekly
	Remaining float64   `json:"remaining"`          // 剩余比例 0..1
	ResetTime time.Time `json:"resetTime,omitzero"` // 窗口重置时间；上游没给时为零值
}

// GroupQuota 是一个分组的全部窗口。
type GroupQuota struct {
	Group       Group    `json:"group"`
	DisplayName string   `json:"displayName"`
	Buckets     []Bucket `json:"buckets"`
}

// Quota 是一次 retrieveUserQuotaSummary 的结果。
type Quota struct {
	FetchedAt time.Time    `json:"fetchedAt"`
	Groups    []GroupQuota `json:"groups"`
}

// Account 是池里的一个 Google 账号。令牌字段永远不序列化到 JSON。
type Account struct {
	Email          string    `json:"email"`
	RefreshToken   string    `json:"-"`
	AccessToken    string    `json:"-"`
	AccessExpiry   time.Time `json:"-"`
	Project        string    `json:"project,omitempty"`
	TierID         string    `json:"tierId,omitempty"`
	TierName       string    `json:"tierName,omitempty"`
	PaidTier       string    `json:"paidTier,omitempty"`
	Status         Status    `json:"status"`
	StatusDetail   string    `json:"statusDetail,omitempty"`
	ValidationURL  string    `json:"validationUrl,omitempty"`
	ProxyURL       string    `json:"-"` // 该账号出网用的代理（http(s)://[user:pass@]host:port），空表示走全局出口；永远不序列化
	Enabled        bool      `json:"enabled"`
	Note           string    `json:"note,omitempty"`            // 备注，例如 "P20 印度"
	Priority       int       `json:"priority,omitempty"`        // 调度优先级，越小越先被选中；0 是默认
	MaxConcurrency int       `json:"max_concurrency,omitempty"` // 账号自己的推理并发上限；0 表示用全局上限
	Weight         int       `json:"weight,omitempty"`          // 调度权重，1–1000；0 和 1 等价，越大分到的流量越多
	LoadFactor     float64   `json:"load_factor,omitempty"`     // 负载系数，参与选号时的容量口径；0 表示按最大并发数
	RoutingOff     bool      `json:"routing_off,omitempty"`     // 路由开关关掉（不参与路由）；仍然检查、刷新额度
	Quota          *Quota    `json:"quota,omitempty"`
	CheckedAt      time.Time `json:"checkedAt,omitzero"` // 最近一次 loadCodeAssist/额度检查的时间
	LastUsedAt     time.Time `json:"lastUsedAt,omitzero"`
	CreatedAt      time.Time `json:"createdAt,omitzero"`
	UpdatedAt      time.Time `json:"updatedAt,omitzero"`
}

// Cooldown 表示某账号的某个分组在 Until 之前不参与轮换。
type Cooldown struct {
	Email  string    `json:"email"`
	Group  Group     `json:"group"`
	Until  time.Time `json:"until"`
	Reason string    `json:"reason"`
}

// 事件类型。
const (
	EventSwitch   = "switch"   // 换号
	EventCooldown = "cooldown" // 进入冷却
	EventStatus   = "status"   // 账号状态变化
	EventAccount  = "account"  // 新增、导入、删除、启用、禁用账号
	EventError    = "error"    // 其他值得展示的错误
	EventOperate  = "operate"  // 看板上的操作：登录、改 Key、改设置、管机器。账号的操作记在 account
)

// Event 是看板上展示的一条事件。
type Event struct {
	ID     int64     `json:"id"`
	Time   time.Time `json:"time"`
	Kind   string    `json:"kind"`
	Email  string    `json:"email,omitempty"`
	Group  Group     `json:"group,omitempty"`
	Detail string    `json:"detail"` // 中文说明，例如 "Gemini 组剩余 8%，低于阈值 10%，从 a@x 切到 b@x"
}

// RequestLog 记录一次发往上游的推理请求或失败请求（每次尝试一条）。
type RequestLog struct {
	Time       time.Time `json:"time"`
	Email      string    `json:"email"`
	Model      string    `json:"model,omitempty"`
	Group      Group     `json:"group,omitempty"`
	Method     string    `json:"method"` // 例如 streamGenerateContent、loadCodeAssist
	Status     int       `json:"status"` // HTTP 状态；网络错误时为 0
	DurationMS int64     `json:"durationMs"`
	Try        int       `json:"try"` // 同一个下游请求里的第几次尝试，从 1 开始
	Via        string    `json:"via"` // mitm 或 endpoint
}

// RequestCount 是某账号在一段时间内的请求统计。
type RequestCount struct {
	Total  int `json:"total"`
	Errors int `json:"errors"` // Status >= 400 或 0
}

// APIKey 是看板里新建的调用方 Key。Key 是完整内容，不进日志。
type APIKey struct {
	ID        string // 和 KeyUsage.KeyID 同一个标识
	Key       string
	Enabled   bool
	CreatedAt time.Time
}

// KeyLabel 是一把调用方 Key 的名称和分组。
type KeyLabel struct {
	KeyID string
	Name  string
	Group string // 用 / 分上下级，例如 100xLAB/测试；空是未分组
}

// KeyUsage 是某个调用方 Key 在一天、一个模型上的用量累计。
type KeyUsage struct {
	KeyID            string    `json:"keyId"` // 由 Key 哈希得到，不存明文
	Day              string    `json:"day"`   // 本地日期 YYYY-MM-DD
	Model            string    `json:"model"` // 模型名；解析失败时为空
	Requests         int       `json:"requests"`
	Errors           int       `json:"errors"`
	PromptTokens     int       `json:"promptTokens"`
	CompletionTokens int       `json:"completionTokens"`
	TotalTokens      int       `json:"totalTokens"`
	LastUsedAt       time.Time `json:"lastUsedAt,omitzero"`
}

// KeyUsageCounts 是一段时间内某个 Key 的用量合计。
type KeyUsageCounts struct {
	Requests         int `json:"requests"`
	Errors           int `json:"errors"`
	PromptTokens     int `json:"promptTokens"`
	CompletionTokens int `json:"completionTokens"`
	TotalTokens      int `json:"totalTokens"`
}

// KeyModelUsage 是某个 Key 在近 7 天里按模型拆分的用量。
type KeyModelUsage struct {
	Model string `json:"model"`
	KeyUsageCounts
}

// KeyUsageView 是看板展示的一个调用方 Key 的用量视图。
type KeyUsageView struct {
	Name       string          `json:"name,omitempty"` // 配置里写的名称；没写时为空
	Group      string          `json:"group"`
	Key        string          `json:"key"` // 打码后的 Key
	KeyID      string          `json:"keyId"`
	Active     bool            `json:"active"`  // 现在能不能用来调用
	Managed    bool            `json:"managed"` // 看板里新建的，能停用、删除；配置文件里的和已删除的是 false
	CreatedAt  time.Time       `json:"createdAt,omitzero"`
	Today      KeyUsageCounts  `json:"today"`
	Week       KeyUsageCounts  `json:"week"` // 近 7 天，含今天
	Total      KeyUsageCounts  `json:"total"`
	LastUsedAt time.Time       `json:"lastUsedAt,omitzero"`
	Models     []KeyModelUsage `json:"models"`
}

// Call 是调用方用 Key 发来的一次对话请求，中间换过几个号也只算一条。不存提问和回答。
type Call struct {
	ID               int64     `json:"id"`
	Time             time.Time `json:"time"` // 请求到达的时间
	KeyID            string    `json:"keyId"`
	Model            string    `json:"model"`           // 调用方写的模型名；没读到时为空
	Email            string    `json:"email,omitempty"` // 最后用的账号；还没选到号就失败时为空
	Status           int       `json:"status"`          // 回给调用方的 HTTP 状态
	Failed           bool      `json:"failed"`          // 和 KeyUsage.Errors 同一个口径
	DurationMS       int64     `json:"durationMs"`
	FirstMS          int64     `json:"firstMs"` // 多久开始有内容；没有内容时为 0
	PromptTokens     int       `json:"promptTokens"`
	CompletionTokens int       `json:"completionTokens"`
	TotalTokens      int       `json:"totalTokens"`
	Error            string    `json:"error,omitempty"` // 失败的原因，令牌和邮箱已去掉
}

// CallFilter 是查 Call 的条件，零值的那几项不限。
type CallFilter struct {
	KeyIDs []string
	Models []string
	Query  string // 模型、账号或失败原因里含有它，不分大小写
	Failed *bool  // 只要失败的或只要成功的
	Since  time.Time
	Limit  int
}

// CallPage 是查到的调用和总数。
type CallPage struct {
	Calls  []Call `json:"calls"`  // 最新的 Limit 条
	Total  int    `json:"total"`  // 除 Failed 外，符合其余条件的条数
	Errors int    `json:"errors"` // 其中失败的
}

// CallHour 是一个整点小时里的调用。
type CallHour struct {
	Time     time.Time `json:"time"`
	Requests int       `json:"requests"`
	Errors   int       `json:"errors"`
	FirstMS  int64     `json:"firstMs"` // 成功的调用平均多久开始有内容；没有时为 0
}

// LastUse 是某个分组最近一次成功的请求用的账号。
type LastUse struct {
	Email string    `json:"email"`
	Time  time.Time `json:"time"`
}

// OAuthToken 是授权码换取或刷新得到的令牌。
type OAuthToken struct {
	AccessToken  string
	RefreshToken string // 刷新时上游可能不返回新的 refresh_token，此时为空
	Expiry       time.Time
	Email        string // 来自 id_token；刷新时可能为空
}

// CodeAssist 是 loadCodeAssist 的结果。
type CodeAssist struct {
	Project       string
	TierID        string
	TierName      string
	PaidTierID    string // 付费订阅 ID，例如 g1-pro-tier；免费号为空
	PaidTier      string // 付费订阅名称，例如 "Google AI Pro"、"Google AI Pro · Trial"
	ValidationURL string // 非空表示账号被要求人工验证
}

// IsPaid 报告账号是否有付费订阅（Google AI Pro、Ultra 等）。免费号和试用版返回 false：
// 试用版与付费版的订阅 ID 相同（都是 g1-pro-tier），只能靠名称里的 "Trial" 区分。
func (c CodeAssist) IsPaid() bool {
	return c.PaidTierID != "" && !strings.Contains(strings.ToLower(c.PaidTier), "trial")
}

// ImportItem 是批量导入的一条账号（看板 API 与 CLI import 共用）。
type ImportItem struct {
	Email        string    `json:"email"`
	RefreshToken string    `json:"refreshToken"`
	AccessToken  string    `json:"accessToken,omitempty"`
	AccessExpiry time.Time `json:"accessExpiry,omitzero"`
	Note         string    `json:"note,omitempty"`
	ProxyURL     string    `json:"proxyUrl,omitempty"` // 可选；为空时已有账号保留原代理，新账号走全局出口
}

// ImportResult 是批量导入的结果。
type ImportResult struct {
	Added   int          `json:"added"`
	Updated int          `json:"updated"`
	Skipped []ImportSkip `json:"skipped,omitempty"` // 没有导入的账号：非付费 Pro，或订阅检查失败
}

// ImportSkip 是一条没有导入的账号及原因。
type ImportSkip struct {
	Email  string `json:"email"`
	Reason string `json:"reason"`
}

// Lease 是账号池为一次上游尝试分配的账号。
type Lease struct {
	Email       string
	AccessToken string
	Project     string
	ProxyURL    string // 该账号出网用的代理，空表示用配置里的默认出口；只在进程内传递，不序列化
}

// Attempt 是代理回报给账号池的一次上游尝试结果。
type Attempt struct {
	Email    string
	Group    Group // 推理请求按模型分组；非推理请求为空
	Model    string
	Method   string // URL 里 ":" 后面的方法名，例如 streamGenerateContent
	Via      string // mitm 或 endpoint
	Status   int    // 上游 HTTP 状态；网络错误时为 0
	Header   map[string][]string
	Body     []byte // 仅在 Status >= 400 时提供，已解压，最多 64KB
	Duration time.Duration
	Try      int
	Err      string // 网络错误说明
	ProxyErr bool   // 网络错误出在代理链路（连代理、代理认证、CONNECT 失败）
}

// AccountView 是看板上展示的一个账号（不含任何令牌）。
type AccountView struct {
	Email          string       `json:"email"`
	Note           string       `json:"note,omitempty"`
	Status         Status       `json:"status"`
	StatusDetail   string       `json:"statusDetail,omitempty"`
	ValidationURL  string       `json:"validationUrl,omitempty"`
	Proxy          string       `json:"proxy,omitempty"`      // 代理地址，只含协议、主机和端口，不含账号密码
	ProxyError     string       `json:"proxyError,omitempty"` // 非空表示代理连不上，账号暂不参与轮换，恢复后自动清掉
	Enabled        bool         `json:"enabled"`
	TierName       string       `json:"tierName,omitempty"`
	PaidTier       string       `json:"paidTier,omitempty"`
	Quota          *Quota       `json:"quota,omitempty"`
	Cooldowns      []Cooldown   `json:"cooldowns,omitempty"`  // 仍未到期的冷却
	CurrentFor     []Group      `json:"currentFor,omitempty"` // 该账号当前承担哪些分组
	CheckedAt      time.Time    `json:"checkedAt,omitzero"`
	LastUsedAt     time.Time    `json:"lastUsedAt,omitzero"`
	Requests24h    RequestCount `json:"requests24h"`
	Inflight       int          `json:"inflight"`        // 正在承接的推理请求数（占用的并发槽）
	MaxConcurrent  int          `json:"max_concurrent"`  // 该账号实际生效的单号推理并发上限（账号自己的或全局的）
	MaxConcurrency int          `json:"max_concurrency"` // 账号自己设的最大并发；0 表示跟随全局上限（编辑时回填用）
	Priority       int          `json:"priority"`        // 调度优先级，越小越先被选中
	Weight         int          `json:"weight"`          // 调度权重，至少 1
	LoadFactor     float64      `json:"load_factor"`     // 负载系数；0 表示按最大并发数
	RoutingOff     bool         `json:"routing_off"`     // true 表示不参与路由
}

// AccountLimits 是账号的调度设置，整组提交（看板「调度」弹窗里的五个字段）。
type AccountLimits struct {
	Priority       int     `json:"priority"`
	MaxConcurrency int     `json:"maxConcurrency"`
	Weight         int     `json:"weight"`
	LoadFactor     float64 `json:"loadFactor"`
	RoutingOff     bool    `json:"routingOff"`
}

// State 是看板 /api/state 的完整返回。
type State struct {
	Now       time.Time        `json:"now"`
	Threshold float64          `json:"threshold"` // 换号阈值：当前号某组剩余低于它时切到别的号
	Current   map[Group]string `json:"current"`   // 每个分组当前使用的账号
	Accounts  []AccountView    `json:"accounts"`  // 顺序：active 在前，其次按 Note、Email
	Events    []Event          `json:"events"`    // 最近 50 条，新的在前

	// LastUsed 是每个分组最近一次成功用的账号。按空闲程度选号时没有固定的当前账号，看这个
	LastUsed map[Group]LastUse `json:"lastUsed"`
}

// ErrNotFound 表示账号不存在。
var ErrNotFound = errors.New("账号不存在")

// ErrInvalid 表示调用方传入的参数无效（看板 API 对应 HTTP 400），用 fmt.Errorf("%w: …", ErrInvalid) 包装说明。
var ErrInvalid = errors.New("参数无效")

// ErrNoAccount 表示没有任何可用账号能承接这个请求。
var ErrNoAccount = errors.New("没有可用账号")

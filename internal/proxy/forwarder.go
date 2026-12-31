package proxy

import (
	"context"
	"net/http"
	"net/url"
	"strings"

	"github.com/riba2534/agy-rotate/internal/certs"
)

// Forwarder 把已经由其它入口（如 OpenAI 兼容接口）组装好的请求交给账号池转发。
// 它保留账号选择、并发槽、换号重试、401 强制刷新和请求记录，但不再做本机代理入口的
// 浏览器 / Host 校验。
type Forwarder struct {
	p *proxy
}

// Trace 收下一次转发用了谁。只在 Forward 返回（或 panic）之后读。
type Trace struct {
	Email string // 最后一次用的账号
	Tries int    // 用了几次账号
}

type traceKey struct{}

// WithTrace 让用这个 ctx 的转发把用到的账号写进 t。
func WithTrace(ctx context.Context, t *Trace) context.Context {
	return context.WithValue(ctx, traceKey{}, t)
}

// NewForwarder 用与代理相同的配置创建转发入口。
func NewForwarder(cfg Config) *Forwarder {
	return &Forwarder{p: New(cfg).(*proxy)}
}

// Forward 把请求按 path 指定的上游相对路径转发；path 必须以 "/" 开头。
func (f *Forwarder) Forward(w http.ResponseWriter, r *http.Request, path string) {
	if !strings.HasPrefix(path, "/") {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", "agy-rotate: 上游路径必须以 / 开头")
		return
	}
	u, err := url.ParseRequestURI(path)
	if err != nil || u.IsAbs() || u.Host != "" {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", "agy-rotate: 上游路径无效")
		return
	}
	r2 := r.Clone(r.Context())
	r2.URL = &url.URL{
		Path:       u.Path,
		RawPath:    u.RawPath,
		ForceQuery: u.ForceQuery,
		RawQuery:   u.RawQuery,
	}
	r2.RequestURI = path
	f.p.forward(w, r2, certs.DailyHost, "openapi")
}

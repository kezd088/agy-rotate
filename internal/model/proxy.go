package model

import (
	"context"
	"net/url"
	"strings"
)

type exitProxyKey struct{}

// WithExitProxy 在 ctx 里记下这次出网要用的代理地址（原始地址，可能带账号密码，只在进程内传递）。
// 地址为空时原样返回，表示走全局默认出口。
func WithExitProxy(ctx context.Context, proxyURL string) context.Context {
	proxyURL = strings.TrimSpace(proxyURL)
	if proxyURL == "" {
		return ctx
	}
	return context.WithValue(ctx, exitProxyKey{}, proxyURL)
}

// ExitProxy 返回 ctx 里的代理地址；没有时返回空串。
func ExitProxy(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	s, _ := ctx.Value(exitProxyKey{}).(string)
	return s
}

// ProxyLabel 返回给人和日志看的代理地址，只含协议、主机和端口，去掉用户名、密码和路径。
// 地址解析失败时返回空串，绝不把原始地址带出去。
func ProxyLabel(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.Port() == "" {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return strings.ToLower(u.Scheme) + "://" + host + ":" + u.Port()
}

// ProxyExitKey 返回判断两个代理是否共用同一出口的标识（主机:端口），忽略协议和账号密码。
// 解析失败返回空串。
func ProxyExitKey(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.Port() == "" {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return host + ":" + u.Port()
}

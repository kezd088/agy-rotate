// Package egress 按代理地址维护彼此独立的出口：每个代理一套连接池（http.Transport），
// 不同代理的账号不共用同一条已建立的连接；代理连不上时直接报错，绝不改走全局代理或直连。
package egress

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/riba2534/agy-rotate/internal/upstream"
)

// DefaultProbeURL 是保存代理前用来确认它能连通 Google 的地址；任何 HTTP 响应都算连通。
const DefaultProbeURL = "https://oauth2.googleapis.com/.well-known/openid-configuration"

const probeTimeout = 15 * time.Second

// Resolver 管理每个出口代理的连接池。空字符串表示配置里的默认出口（全局上游代理或直连）。
type Resolver struct {
	global upstream.DialFunc // AGY_ROTATE_UPSTREAM_PROXY 解析出的拨号函数；nil 为直连
	// ProbeURL 是探测代理用的地址，测试可以替换。
	ProbeURL string

	mu    sync.Mutex
	exits map[string]*exit
}

type exit struct {
	tr *http.Transport
}

// New 返回按出口代理分发连接的解析器；global 为配置里的全局上游代理拨号函数，可为 nil。
func New(global upstream.DialFunc) *Resolver {
	return &Resolver{global: global, ProbeURL: DefaultProbeURL, exits: map[string]*exit{}}
}

// get 返回代理对应的出口，不存在时创建。调用方调用前已将 proxy 去掉首尾空白。
func (r *Resolver) get(proxy string) (*exit, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e, ok := r.exits[proxy]; ok {
		return e, nil
	}
	dial := r.global
	if proxy != "" {
		d, err := upstream.Dialer(proxy)
		if err != nil {
			// 不把原始地址带进错误（里面可能有密码）
			return nil, &upstream.ProxyError{Err: err}
		}
		dial = d
	}
	if dial == nil {
		nd := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
		dial = nd.DialContext
	}
	e := &exit{tr: &http.Transport{
		Proxy:                 nil,
		DialContext:           dial,
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 10 * time.Minute,
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConnsPerHost:   16,
	}}
	r.exits[proxy] = e
	return e, nil
}

// ForwardTransport 返回经该代理转发 Cloud Code 请求用的连接池。同一代理的账号共用它，不同代理各自独立。
func (r *Resolver) ForwardTransport(proxy string) (http.RoundTripper, error) {
	e, err := r.get(strings.TrimSpace(proxy))
	if err != nil {
		return nil, err
	}
	return e.tr, nil
}

// GoogleClient 返回经该代理调用 Google 接口的客户端（30 秒超时）。
func (r *Resolver) GoogleClient(proxy string) (*http.Client, error) {
	e, err := r.get(strings.TrimSpace(proxy))
	if err != nil {
		return nil, err
	}
	return &http.Client{Timeout: 30 * time.Second, Transport: e.tr}, nil
}

// CloseIdle 关闭该代理连接池里的空闲连接，并释放这个出口的缓存（在用的请求不受影响）。
func (r *Resolver) CloseIdle(proxy string) {
	proxy = strings.TrimSpace(proxy)
	r.mu.Lock()
	e, ok := r.exits[proxy]
	delete(r.exits, proxy)
	r.mu.Unlock()
	if ok {
		e.tr.CloseIdleConnections()
	}
}

// Probe 经指定代理访问一次 Google，确认代理能连上、认证通过并且 CONNECT 隧道能到达 Google。
// 代理地址为空或格式不对时返回错误；返回的错误不含代理账号密码。
func (r *Resolver) Probe(ctx context.Context, proxy string) error {
	proxy = strings.TrimSpace(proxy)
	if proxy == "" {
		return upstream.NewProxyError("代理地址为空")
	}
	dial, err := upstream.Dialer(proxy)
	if err != nil {
		return &upstream.ProxyError{Err: err}
	}
	tr := &http.Transport{
		Proxy:               nil,
		DialContext:         dial,
		ForceAttemptHTTP2:   true,
		TLSHandshakeTimeout: 15 * time.Second,
	}
	defer tr.CloseIdleConnections()
	actx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(actx, http.MethodGet, r.ProbeURL, nil)
	if err != nil {
		return errors.New("代理探测地址无效")
	}
	resp, err := (&http.Client{Transport: tr}).Do(req)
	if err != nil {
		if upstream.IsProxyError(err) {
			return err
		}
		return &upstream.ProxyError{Err: err}
	}
	io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
	resp.Body.Close()
	return nil
}

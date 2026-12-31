// Package upstream 让程序经 HTTP 代理出网，不依赖环境里的 HTTPS_PROXY：agy 的 HTTPS_PROXY 指向的正是本程序。
package upstream

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// LoopMarker 是 CONNECT 请求里 Via 头的值。本程序的代理收到它，说明上游代理又指回了自己。
const LoopMarker = "1.1 agy-rotate"

// ProxyError 表示失败出在代理链路本身：连不上代理、代理认证失败、CONNECT 被拒。
// 错误文本里永远不含代理的账号密码，上层据此把账号暂记为「代理连不上」而不是账号失效。
type ProxyError struct {
	Err error
}

func (e *ProxyError) Error() string { return e.Err.Error() }
func (e *ProxyError) Unwrap() error { return e.Err }

// NewProxyError 把一条说明包成代理错误。
func NewProxyError(msg string) error { return &ProxyError{Err: errors.New(msg)} }

// IsProxyError 判断错误链里是否有代理链路错误。
func IsProxyError(err error) bool {
	var pe *ProxyError
	return errors.As(err, &pe)
}

const connectTimeout = 15 * time.Second // 连接代理、TLS 握手和 CONNECT 合计

// DialFunc 与 net.Dialer.DialContext 同签名，HTTP 请求和 TCP 隧道共用。
type DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error)

// Dialer 返回经代理 CONNECT 出网的拨号函数，地址形如 http(s)://[用户:密码@]主机:端口。
// 地址为空时返回 nil，由调用方按原来的方式直连。代理不可用时返回错误，不会改走直连。
func Dialer(raw string) (DialFunc, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.Port() == "" ||
		strings.Trim(u.Path, "/") != "" || u.RawQuery != "" || u.Fragment != "" {
		// 不带上原始地址和 url.Parse 的错误，里面可能有密码。
		return nil, errors.New("上游代理地址应为 http://主机:端口 或 https://主机:端口，用户名和密码里的特殊字符要做 URL 编码")
	}
	return (&dialer{proxy: u}).dial, nil
}

type dialer struct {
	proxy *url.URL
	roots *x509.CertPool // 校验 https 代理证书用，nil 为系统根证书；测试注入
}

func (d *dialer) dial(ctx context.Context, _, addr string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()
	nd := net.Dialer{KeepAlive: 30 * time.Second}
	conn, err := nd.DialContext(ctx, "tcp", d.proxy.Host)
	if err != nil {
		return nil, &ProxyError{Err: fmt.Errorf("连接上游代理：%w", err)}
	}
	if d.proxy.Scheme == "https" {
		conn = tls.Client(conn, &tls.Config{ServerName: d.proxy.Hostname(), RootCAs: d.roots})
	}
	// 代理迟迟不响应时靠关闭连接打断读写；建好之后连接不再受 ctx 影响。
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	err = d.connect(conn, addr)
	if !stop() {
		err = ctx.Err()
	}
	if err != nil {
		conn.Close()
		return nil, &ProxyError{Err: fmt.Errorf("经上游代理连接 %s：%w", addr, err)}
	}
	return conn, nil
}

func (d *dialer) connect(conn net.Conn, addr string) error {
	req := &http.Request{Method: http.MethodConnect, URL: &url.URL{Opaque: addr}, Host: addr,
		Header: http.Header{"Via": {LoopMarker}}}
	if u := d.proxy.User; u != nil {
		password, _ := u.Password()
		req.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(u.Username()+":"+password)))
	}
	if err := req.Write(conn); err != nil {
		return err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("代理返回 HTTP %d", resp.StatusCode)
	}
	// 隧道里都是客户端先发数据，这时不该有多余字节；有就报错，避免悄悄丢掉。
	if br.Buffered() > 0 {
		return errors.New("代理在 CONNECT 响应后多发了数据")
	}
	return nil
}

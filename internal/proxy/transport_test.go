package proxy

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/riba2534/agy-rotate/internal/certs"
)

// stallConn 模拟线路中断但没有 FIN/RST 的连接：stalled 之后写入的数据都丢失，对端收不到，也就不会有应答。
type stallConn struct {
	net.Conn
	stalled atomic.Bool
}

func (c *stallConn) Write(p []byte) (int, error) {
	if c.stalled.Load() {
		return len(p), nil
	}
	return c.Conn.Write(p)
}

// pipeListener 接受 dial 经 net.Pipe 送来的连接，用在 synctest 里代替真实网络。
type pipeListener struct {
	conns  chan net.Conn
	closed chan struct{}
}

func (l *pipeListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *pipeListener) Close() error   { close(l.closed); return nil }
func (l *pipeListener) Addr() net.Addr { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)} }

// newPipeUpstream 在 synctest 里起一个 HTTP/2 上游和使用默认 Transport 的代理。
// conns 按建立顺序返回代理到上游的连接。
func newPipeUpstream(t *testing.T, rot *fakeRotator, upstream http.HandlerFunc) (h http.Handler, conns func() []*stallConn) {
	t.Helper()
	ca, err := certs.LoadOrCreate(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := ca.Leaf(certs.DailyHost)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM(ca.CertPEM())

	ln := &pipeListener{conns: make(chan net.Conn), closed: make(chan struct{})}
	srv := &http.Server{
		Handler: upstream,
		// net.Pipe 没有缓冲：服务端握手后写会话票据、客户端写 HTTP/2 前言会互相等待，所以关掉票据。
		TLSConfig: &tls.Config{Certificates: []tls.Certificate{*leaf}, SessionTicketsDisabled: true},
		ErrorLog:  slog.NewLogLogger(slog.DiscardHandler, slog.LevelError),
	}
	go srv.ServeTLS(ln, "", "")

	var dialed []*stallConn // 请求是逐个发的，不会并发拨号
	tr := newTransport(func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		c := &stallConn{Conn: client}
		dialed = append(dialed, c)
		ln.conns <- server
		return c, nil
	})
	tr.TLSClientConfig = &tls.Config{RootCAs: roots}
	t.Cleanup(func() {
		tr.CloseIdleConnections()
		srv.Close()
	})
	return New(Config{Rotator: rot, Transport: tr, Log: slog.New(slog.DiscardHandler)}), func() []*stallConn { return dialed }
}

// postTo 发一个推理请求，下游最多等 5 分钟，和 agy 一致。
func postTo(t *testing.T, h http.Handler) *httptest.ResponseRecorder {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	r := httptest.NewRequestWithContext(ctx, http.MethodPost, streamPath, strings.NewReader(claudeBody))
	r.Host = "127.0.0.1:18131"
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestStalledUpstreamConnReplaced(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
		h, conns := newPipeUpstream(t, rot, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, r.Proto) })

		if w := postTo(t, h); w.Code != 200 || w.Body.String() != "HTTP/2.0" {
			t.Fatalf("连接正常时得到 %d %q", w.Code, w.Body)
		}
		conns()[0].stalled.Store(true)

		start := time.Now()
		if w := postTo(t, h); w.Code != 200 || w.Body.String() != "HTTP/2.0" {
			t.Errorf("连接中断后得到 %d %q，期望在新连接上重试成功", w.Code, w.Body)
		}
		if d := time.Since(start); d > time.Minute {
			t.Errorf("用了 %v 才换掉中断的连接，期望不超过 1 分钟", d)
		}
		if n := len(conns()); n != 2 {
			t.Errorf("共建立 %d 条连接，期望 2", n)
		}
	})
}

func TestQuietStreamKeepsConn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
		h, conns := newPipeUpstream(t, rot, func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(2 * time.Minute) // 思考中，还没有响应头
			io.WriteString(w, "前半")
			w.(http.Flusher).Flush()
			time.Sleep(2 * time.Minute) // 已经开始输出，中途停顿
			io.WriteString(w, "后半")
		})
		if w := postTo(t, h); w.Code != 200 || w.Body.String() != "前半后半" {
			t.Errorf("得到 %d %q，期望完整的回答", w.Code, w.Body)
		}
		if n := len(conns()); n != 1 {
			t.Errorf("共建立 %d 条连接，期望 1", n)
		}
		if reports := rot.waitReports(t, 1); len(reports) != 1 || reports[0].Status != 200 {
			t.Errorf("Report = %+v", reports)
		}
	})
}

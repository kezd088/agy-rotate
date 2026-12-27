package upstream

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// connectProxy 是最小的 CONNECT 代理：记录收到的 CONNECT 请求，隧道一律接到 target。
type connectProxy struct {
	target string
	status int // 非 0 时直接返回这个状态码

	mu   sync.Mutex
	reqs []*http.Request
}

func (p *connectProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	p.reqs = append(p.reqs, r)
	p.mu.Unlock()
	if p.status != 0 {
		w.WriteHeader(p.status)
		return
	}
	up, err := net.Dial("tcp", p.target)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer up.Close()
	conn, _, err := http.NewResponseController(w).Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n")
	go io.Copy(up, conn)
	io.Copy(conn, up)
}

func (p *connectProxy) seen() []*http.Request {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]*http.Request(nil), p.reqs...)
}

func newTarget(t *testing.T, h http.HandlerFunc) *httptest.Server {
	t.Helper()
	srv := httptest.NewUnstartedServer(h)
	srv.EnableHTTP2 = true
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv
}

// clientVia 返回经 dial 出网的客户端；httptest 的证书对 example.com 有效。
func clientVia(t *testing.T, target *httptest.Server, dial DialFunc) *http.Client {
	t.Helper()
	tr := target.Client().Transport.(*http.Transport).Clone()
	tr.DialContext = dial
	tr.ForceAttemptHTTP2 = true
	t.Cleanup(tr.CloseIdleConnections)
	return &http.Client{Transport: tr, Timeout: 10 * time.Second}
}

func mustDialer(t *testing.T, raw string) DialFunc {
	t.Helper()
	dial, err := Dialer(raw)
	if err != nil || dial == nil {
		t.Fatalf("Dialer 失败：%v", err)
	}
	return dial
}

// 代理只能看到目标地址和自己的凭据，看不到请求里的 token；目标也看不到代理凭据。
func TestDialerKeepsTokensApart(t *testing.T) {
	type got struct {
		proto  string
		header http.Header
	}
	gotc := make(chan got, 1)
	target := newTarget(t, func(w http.ResponseWriter, r *http.Request) { gotc <- got{r.Proto, r.Header} })

	for _, scheme := range []string{"http", "https"} {
		t.Run(scheme, func(t *testing.T) {
			p := &connectProxy{target: target.Listener.Addr().String()}
			srv := httptest.NewUnstartedServer(p)
			var roots *x509.CertPool
			if scheme == "https" {
				srv.StartTLS()
				roots = x509.NewCertPool()
				roots.AddCert(srv.Certificate())
			} else {
				srv.Start()
			}
			t.Cleanup(srv.Close)
			u, _ := url.Parse(srv.URL)
			u.User = url.UserPassword("alice", "p@ss")

			req, _ := http.NewRequest(http.MethodPost, "https://example.com/x", strings.NewReader("{}"))
			req.Header.Set("Authorization", "Bearer upstream-token")
			resp, err := clientVia(t, target, (&dialer{proxy: u, roots: roots}).dial).Do(req)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()

			reqs := p.seen()
			if len(reqs) != 1 || reqs[0].Method != http.MethodConnect || reqs[0].Host != "example.com:443" {
				t.Fatalf("代理收到 %+v", reqs)
			}
			h := reqs[0].Header
			if h.Get("Proxy-Authorization") != "Basic YWxpY2U6cEBzcw==" || h.Get("Via") != LoopMarker || h.Get("Authorization") != "" {
				t.Errorf("CONNECT 请求头 %v", h)
			}
			g := <-gotc
			if g.proto != "HTTP/2.0" || g.header.Get("Authorization") != "Bearer upstream-token" || g.header.Get("Proxy-Authorization") != "" {
				t.Errorf("目标收到 %s %v", g.proto, g.header)
			}
		})
	}
}

// 请求已经发到目标后连接断开，只能报错，不能重放：重放会重复扣额度。
func TestDialerHTTP2DoesNotReplay(t *testing.T) {
	var hits atomic.Int32
	var target *httptest.Server
	target = newTarget(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/warm" {
			return
		}
		io.Copy(io.Discard, r.Body)
		hits.Add(1)
		if r.URL.Path == "/reset" {
			panic(http.ErrAbortHandler)
		}
		target.CloseClientConnections()
	})
	proxy := httptest.NewServer(&connectProxy{target: target.Listener.Addr().String()})
	t.Cleanup(proxy.Close)
	hc := clientVia(t, target, mustDialer(t, proxy.URL))

	for i, path := range []string{"/reset", "/close"} {
		resp, err := hc.Get("https://example.com/warm") // 让请求落在复用的 HTTP/2 连接上
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.ProtoMajor != 2 {
			t.Fatalf("协议是 %s", resp.Proto)
		}
		resp, err = hc.Post("https://example.com"+path, "application/json", strings.NewReader("{}"))
		if err == nil {
			resp.Body.Close()
			t.Fatalf("%s 应该报错", path)
		}
		if n := hits.Load(); n != int32(i+1) {
			t.Fatalf("%s 之后目标共收到 %d 次，应为 %d", path, n, i+1)
		}
	}
}

// 代理拒绝时返回它的状态码，不改走直连，错误里没有密码。
func TestDialerProxyRefusal(t *testing.T) {
	var hits atomic.Int32
	target := newTarget(t, func(http.ResponseWriter, *http.Request) { hits.Add(1) })
	proxy := httptest.NewServer(&connectProxy{status: http.StatusProxyAuthRequired})
	t.Cleanup(proxy.Close)
	dial := mustDialer(t, strings.Replace(proxy.URL, "http://", "http://alice:secret@", 1))
	conn, err := dial(t.Context(), "tcp", target.Listener.Addr().String())
	if err == nil {
		conn.Close()
		t.Fatal("应该报错")
	}
	if !strings.Contains(err.Error(), "407") || strings.Contains(err.Error(), "secret") {
		t.Errorf("错误为 %v", err)
	}
	if hits.Load() != 0 {
		t.Error("不应直连目标")
	}
}

// 代理接受连接但不响应时，取消请求要能立即返回，并关闭到代理的连接。
func TestDialerCancelsSilentProxy(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	closed := make(chan struct{})
	ctx, cancel := context.WithCancel(t.Context())
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		br := bufio.NewReader(c)
		http.ReadRequest(br)
		cancel()
		br.ReadByte() // 对端关闭后返回
		close(closed)
	}()
	conn, err := mustDialer(t, "http://"+ln.Addr().String())(ctx, "tcp", "example.com:443")
	if err == nil {
		conn.Close()
		t.Fatal("应该报错")
	}
	if ctx.Err() == nil || !strings.Contains(err.Error(), context.Canceled.Error()) {
		t.Errorf("错误为 %v", err)
	}
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Error("到代理的连接没有关闭")
	}
}

// 握手用的 ctx 取消后，已经建好的连接要能继续用。
func TestDialerConnOutlivesContext(t *testing.T) {
	target := newTarget(t, func(http.ResponseWriter, *http.Request) {})
	proxy := httptest.NewServer(&connectProxy{target: target.Listener.Addr().String()})
	t.Cleanup(proxy.Close)
	ctx, cancel := context.WithCancel(t.Context())
	conn, err := mustDialer(t, proxy.URL)(ctx, "tcp", "example.com:443")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	cancel()
	time.Sleep(20 * time.Millisecond)
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	cfg := target.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	cfg.ServerName = "example.com"
	if err := tls.Client(conn, cfg).HandshakeContext(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func TestDialerAddress(t *testing.T) {
	for _, raw := range []string{"", "  "} {
		if dial, err := Dialer(raw); dial != nil || err != nil {
			t.Errorf("%q 应为直连，得到 %v", raw, err)
		}
	}
	for _, raw := range []string{"http://127.0.0.1:7890", "https://proxy.example.test:443/", "http://u:p%24@[::1]:7890"} {
		mustDialer(t, raw)
	}
	for _, raw := range []string{
		"127.0.0.1:7890", "socks5://127.0.0.1:7890", "http://127.0.0.1", "http://:7890",
		"http://u:secret@127.0.0.1:7890/path", "http://u:secret@127.0.0.1:7890?x=1", "http://u:secret%zz@127.0.0.1:7890",
	} {
		if dial, err := Dialer(raw); dial != nil || err == nil || strings.Contains(err.Error(), "secret") {
			t.Errorf("%q 应报错且不带密码，得到 %v", raw, err)
		}
	}
}

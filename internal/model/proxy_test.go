package model

import (
	"context"
	"testing"
)

func TestProxyLabelStripsCredentials(t *testing.T) {
	cases := []struct{ raw, label, key string }{
		{"", "", ""},
		{"http://user:pa55@proxy.example.com:8080", "http://proxy.example.com:8080", "proxy.example.com:8080"},
		{"https://u:p@Proxy.Example.COM:8443/", "https://proxy.example.com:8443", "proxy.example.com:8443"},
		{"http://10.0.0.1:3128", "http://10.0.0.1:3128", "10.0.0.1:3128"},
		{"http://[::1]:3128", "http://[::1]:3128", "[::1]:3128"},
		{"socks5://u:p@h:1", "", "h:1"},
		{"http://user:pw@host", "", ""},
		{"::bad", "", ""},
	}
	for _, c := range cases {
		if got := ProxyLabel(c.raw); got != c.label {
			t.Errorf("ProxyLabel(%q) = %q，期望 %q", c.raw, got, c.label)
		}
		if got := ProxyExitKey(c.raw); got != c.key {
			t.Errorf("ProxyExitKey(%q) = %q，期望 %q", c.raw, got, c.key)
		}
		if l := ProxyLabel(c.raw); l != "" && containsAny(l, "user", "pa55", "u:p", "pw") {
			t.Errorf("ProxyLabel(%q) 带出了凭据：%q", c.raw, l)
		}
	}
}

func containsAny(s string, subs ...string) bool {
	for _, sub := range subs {
		if len(sub) > 0 && len(s) >= len(sub) {
			for i := 0; i+len(sub) <= len(s); i++ {
				if s[i:i+len(sub)] == sub {
					return true
				}
			}
		}
	}
	return false
}

func TestExitProxyContext(t *testing.T) {
	base := context.Background()
	if got := ExitProxy(WithExitProxy(base, "   ")); got != "" {
		t.Fatalf("空代理不应写进 ctx：%q", got)
	}
	ctx := WithExitProxy(base, " http://u:p@h:1 ")
	if got := ExitProxy(ctx); got != "http://u:p@h:1" {
		t.Fatalf("ExitProxy = %q", got)
	}
	if got := ExitProxy(base); got != "" {
		t.Fatalf("原 ctx 不应被改动：%q", got)
	}
}

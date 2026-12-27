package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/riba2534/agy-rotate/internal/client"
)

func TestCheckServerURL(t *testing.T) {
	for raw, ok := range map[string]bool{
		"https://gateway.example.test":       true,
		"https://gateway.example.test:23333": true,
		"http://127.0.0.1:18120":             true,
		"http://localhost:18120":             true,
		"http://gateway.example.test":        false,
		"http://127.0.0.1.example.test":      false,
		"http://localhost.example.test":      false,
		"http://127.0.0.1@example.test":      false,
		"https://":                           false,
		"gateway.example.test":               false,
	} {
		if err := checkServerURL(raw); (err == nil) != ok {
			t.Errorf("checkServerURL(%q) = %v，期望通过=%v", raw, err, ok)
		}
	}
}

// 已保存的机器 token 不能发给 --server 指定的其他地址。
func TestAgentKeepsSavedTokenForSavedServer(t *testing.T) {
	var hits atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	t.Cleanup(other.Close)
	t.Setenv("AGY_ROTATE_CLIENT_DIR", t.TempDir())
	if err := client.Save(client.Config{Server: "https://gateway.example.test", MachineID: "m1"}, "saved-token"); err != nil {
		t.Fatal(err)
	}
	// 用无效的监听地址让 agent 在启动监听时立即返回，不会真的跑起来。
	run := func(args ...string) error {
		return cmdAgent(t.Context(), append([]string{"--listen", "127.0.0.1:-1", "--ca-dir", t.TempDir()}, args...))
	}
	if err := run("--server", other.URL); err == nil || !strings.Contains(err.Error(), "--token-file") {
		t.Fatalf("应要求 --token-file，得到 %v", err)
	}
	tokenFile := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(tokenFile, []byte("other-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		nil,
		{"--server", "https://gateway.example.test/"},
		{"--server", other.URL, "--token-file", tokenFile},
	} {
		if err := run(args...); err == nil || strings.Contains(err.Error(), "--token-file") {
			t.Errorf("%v 应走到启动监听，得到 %v", args, err)
		}
	}
	if hits.Load() != 0 {
		t.Errorf("其他地址收到了 %d 次请求", hits.Load())
	}
}

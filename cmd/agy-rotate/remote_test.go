package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/riba2534/agy-rotate/internal/client"
)

func TestClientStatusRequiresHeartbeat(t *testing.T) {
	t.Setenv("AGY_ROTATE_CLIENT_DIR", t.TempDir())
	for _, tc := range []struct {
		status  int
		body    string
		wantErr string
	}{
		{http.StatusUnauthorized, `{"error":"invalid machine token"}`, `401 {"error":"invalid machine token"}`},
		{http.StatusNotFound, "not found", "404"},
		{http.StatusInternalServerError, "storage failure", "500"},
		{http.StatusOK, "<html>login</html>", "心跳"},
		{http.StatusOK, `{"ok":false,"machine_id":"m1"}`, "心跳"},
		{http.StatusOK, `{"ok":true}`, "心跳"},
		{http.StatusOK, `{"ok":true,"machine_id":"m2"}`, "机器 ID"},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/gateway/v1/health" {
				io.WriteString(w, `{"ok":true,"remote":true}`)
				return
			}
			w.WriteHeader(tc.status)
			io.WriteString(w, tc.body)
		}))
		t.Cleanup(srv.Close)
		if err := client.Save(client.Config{Server: srv.URL, MachineID: "m1"}, "token"); err != nil {
			t.Fatal(err)
		}
		if err := cmdClientStatus(t.Context()); err == nil || !strings.Contains(err.Error(), tc.wantErr) {
			t.Errorf("HTTP %d %s: 期望错误包含 %q，得到 %v", tc.status, tc.body, tc.wantErr, err)
		}
	}
}

// 已有脚本靠状态行里的 "ok":true 判断成功，输出要保留响应 JSON。
func TestClientStatusPrintsResponse(t *testing.T) {
	const body = `{"ok":true,"machine_id":"m1"}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, body+"\n") }))
	t.Cleanup(srv.Close)
	t.Setenv("AGY_ROTATE_CLIENT_DIR", t.TempDir())
	if err := client.Save(client.Config{Server: srv.URL, MachineID: "m1"}, "token"); err != nil {
		t.Fatal(err)
	}
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	stdout := os.Stdout
	os.Stdout = w
	err = cmdClientStatus(t.Context())
	os.Stdout = stdout
	w.Close()
	if err != nil {
		t.Fatal(err)
	}
	if out, _ := io.ReadAll(r); !strings.HasSuffix(string(out), "状态："+body+"\n") {
		t.Errorf("输出里没有响应 JSON：%s", out)
	}
}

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

func TestClientInstallRejectsPlainHTTP(t *testing.T) {
	err := cmdClientInstall(t.Context(), []string{"--server", "http://127.0.0.1.example.test", "--token", "t"})
	if err == nil || !strings.Contains(err.Error(), "HTTPS") {
		t.Fatalf("应要求 HTTPS，得到 %v", err)
	}
}

// 已保存的机器 token 只能发给已保存的中心：换了地址又没给出可用的 token 文件时要报错。
func TestAgentKeepsSavedTokenForSavedServer(t *testing.T) {
	t.Setenv("AGY_ROTATE_CLIENT_DIR", t.TempDir())
	if err := client.Save(client.Config{Server: "https://gateway.example.test", MachineID: "m1"}, "saved-token"); err != nil {
		t.Fatal(err)
	}
	tokenFile := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(tokenFile, []byte("other-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	const other = "https://other.example.test"
	for _, tc := range []struct {
		args []string
		want string // 错误里应包含的文字
	}{
		{[]string{"--server", other}, "--token-file"},
		{[]string{"--server", other, "--token-file", tokenFile + ".missing"}, "读取 token 文件"},
		// 下面几种应通过检查，走到用无效端口启动监听这一步才返回。
		{nil, "invalid port"},
		{[]string{"--server", "https://gateway.example.test/"}, "invalid port"},
		{[]string{"--server", other, "--token-file", tokenFile}, "invalid port"},
	} {
		args := append([]string{"--listen", "127.0.0.1:-1", "--ca-dir", t.TempDir()}, tc.args...)
		if err := cmdAgent(t.Context(), args); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%v：错误应包含 %q，得到 %v", tc.args, tc.want, err)
		}
	}
}

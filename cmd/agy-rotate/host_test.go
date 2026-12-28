package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/deploy"
	"github.com/riba2534/agy-rotate/internal/certs"
	"github.com/riba2534/agy-rotate/internal/googleapi"
	"github.com/riba2534/agy-rotate/internal/model"
)

func TestBucketTextTreatsPassedResetAsFull(t *testing.T) {
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	q := &model.Quota{Groups: []model.GroupQuota{{Group: model.GroupGemini, Buckets: []model.Bucket{
		{BucketID: "gemini-5h", Window: "5h", Remaining: 0.2, ResetTime: now.Add(-time.Minute)},
		{BucketID: "gemini-weekly", Window: "weekly", Remaining: 0.4, ResetTime: now.Add(time.Hour)},
	}}}}
	if got := bucketText(q, model.GroupGemini, "5h", now); got != "100%" {
		t.Fatalf("已过重置时间的窗口应显示 100%%，得到 %q", got)
	}
	if got := bucketText(q, model.GroupGemini, "weekly", now); got != "40%" {
		t.Fatalf("weekly = %q", got)
	}
	if got := bucketText(q, model.Group3P, "5h", now); got != "-" {
		t.Fatalf("缺少分组应显示 -，得到 %q", got)
	}
	if got := bucketText(nil, model.GroupGemini, "5h", now); got != "-" {
		t.Fatalf("额度未知应显示 -，得到 %q", got)
	}
}

func TestFindAgySkipsGeneratedDeployShimAndFindsAgyInShimDir(t *testing.T) {
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	// 场景 1：真实 agy 直接位于 ~/.local/bin（与 shimDir 同目录）
	localBin := shimDir()
	if err := os.MkdirAll(localBin, 0o755); err != nil {
		t.Fatal(err)
	}
	realAgy := filepath.Join(localBin, "agy")
	if err := os.WriteFile(realAgy, []byte("\x7fELF binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	// 场景 2：PATH 前面放一份由 deploy.Shim 生成的真实包装脚本（防止 shimMarker 漂移）
	frontDir := filepath.Join(home, "front-shim")
	if err := os.MkdirAll(frontDir, 0o755); err != nil {
		t.Fatal(err)
	}
	script, err := deploy.Shim(deploy.ShimParams{RealAgy: realAgy, ProxyAddr: "127.0.0.1:18121", TerminalMode: "direct"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(frontDir, "agy"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	wantPath := frontDir + string(os.PathListSeparator) + localBin
	t.Setenv("PATH", wantPath)
	got, err := googleapi.FindAgyBinary()
	if err != nil || got != realAgy {
		t.Fatalf("FindAgyBinary() = %q, %v; want %q", got, err, realAgy)
	}
	if os.Getenv("PATH") != wantPath {
		t.Fatalf("PATH mutated: got %q, want %q", os.Getenv("PATH"), wantPath)
	}
}

func TestEnvFileRoundTripEscapesComposeDollars(t *testing.T) {
	path := t.TempDir() + "/.env"
	want := map[string]string{
		"AGY_ROTATE_ADMIN_PASSWORD_HASH": "pbkdf2-sha256$120000$abc$def",
		"AGY_ROTATE_CLIENT_SECRET":       "secret$with$$dollars",
	}
	if err := writeEnvFile(path, want); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) == "" || !strings.Contains(string(raw), "pbkdf2-sha256$$120000$$abc$$def") {
		t.Fatalf("Compose 转义未写入：%s", raw)
	}
	got := readEnvFile(path)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("读回环境变量 = %#v，想要 %#v", got, want)
	}
}

func TestServiceURLsUseDeploymentEnvWhenShellIsUnset(t *testing.T) {
	t.Setenv("AGY_ROTATE_SERVER", "")
	t.Setenv("AGY_ROTATE_PROXY", "")
	home := t.TempDir()
	t.Setenv("HOME", home)
	dir := home + "/.config/agy-rotate-docker"
	path := dir + "/.env"
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("AGY_ROTATE_PUBLIC_URL=https://gateway.example.test\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	compose := "      AGY_ROTATE_PUBLIC_URL: http://127.0.0.1:18220\n      AGY_ROTATE_WEB_LISTEN: 0.0.0.0:18220\n      AGY_ROTATE_PROXY_LISTEN: 0.0.0.0:18131\n"
	if err := os.WriteFile(dir+"/compose.yaml", []byte(compose), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := serverURL(); got != "https://gateway.example.test" {
		t.Fatalf("serverURL() = %q", got)
	}
	if got := proxyAddr(); got != "127.0.0.1:18131" {
		t.Fatalf("proxyAddr() = %q", got)
	}
}

func TestServerURLDiscoversCustomWebPortFromCompose(t *testing.T) {
	t.Run("本地自定义端口由 deploy.Compose 生成", func(t *testing.T) {
		t.Setenv("AGY_ROTATE_SERVER", "")
		t.Setenv("AGY_ROTATE_PROXY", "")
		home := t.TempDir()
		t.Setenv("HOME", home)
		dir := filepath.Join(home, ".config", "agy-rotate-docker")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, ".env"), []byte("AGY_ROTATE_REMOTE_ENABLED=false\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		compose, err := deploy.Compose(deploy.ComposeParams{
			Image:     "agy-rotate:local",
			WebPort:   18220,
			ProxyPort: 18221,
			TZ:        "Asia/Singapore",
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "compose.yaml"), []byte(compose), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := serverURL(); got != "http://127.0.0.1:18220" {
			t.Fatalf("serverURL() = %q, want http://127.0.0.1:18220", got)
		}
		if got := proxyAddr(); got != "127.0.0.1:18221" {
			t.Fatalf("proxyAddr() = %q, want 127.0.0.1:18221", got)
		}
	})

	cases := []struct {
		name      string
		compose   string
		wantURL   string
		wantProxy string
	}{
		{
			name:      "无 compose 时用默认端口",
			wantURL:   "http://127.0.0.1:18120",
			wantProxy: "127.0.0.1:18121",
		},
		{
			name:      "去掉引号和行内注释，跳过注释行",
			compose:   "      # AGY_ROTATE_PUBLIC_URL: https://commented.invalid\r\n      AGY_ROTATE_PUBLIC_URL: \"https://gw.example.test/\" # \"prod\"\r\n      AGY_ROTATE_PROXY_LISTEN: '0.0.0.0:18221' # proxy\r\n",
			wantURL:   "https://gw.example.test",
			wantProxy: "127.0.0.1:18221",
		},
		{
			name:      "大写协议、转义美元符、单引号包裹与未加引号末尾撇号",
			compose:   "      AGY_ROTATE_PUBLIC_URL: HTTP://127.0.0.1:18220/app$$v1'\n      AGY_ROTATE_PROXY_LISTEN: '0.0.0.0:18221' # proxy\n",
			wantURL:   "HTTP://127.0.0.1:18220/app$v1'",
			wantProxy: "127.0.0.1:18221",
		},
		{
			name:      "单引号标量中的双撇号与末尾冒号还原",
			compose:   "      AGY_ROTATE_PUBLIC_URL: 'http://localhost:18220/sub$$1:''a''' # prod\n      AGY_ROTATE_PROXY_LISTEN: 0.0.0.0:18221\n",
			wantURL:   "http://localhost:18220/sub$1:'a'",
			wantProxy: "127.0.0.1:18221",
		},
		{
			name:      "未展开的变量用默认端口",
			compose:   "      AGY_ROTATE_PUBLIC_URL: ${AGY_ROTATE_PUBLIC_URL}\n      AGY_ROTATE_PROXY_LISTEN: ${AGY_ROTATE_PROXY_LISTEN}\n",
			wantURL:   "http://127.0.0.1:18120",
			wantProxy: "127.0.0.1:18121",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AGY_ROTATE_SERVER", "")
			t.Setenv("AGY_ROTATE_PROXY", "")
			home := t.TempDir()
			t.Setenv("HOME", home)
			if tc.compose != "" {
				dir := filepath.Join(home, ".config", "agy-rotate-docker")
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "compose.yaml"), []byte(tc.compose), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			if got := serverURL(); got != tc.wantURL {
				t.Fatalf("serverURL() = %q, want %q", got, tc.wantURL)
			}
			if got := proxyAddr(); got != tc.wantProxy {
				t.Fatalf("proxyAddr() = %q, want %q", got, tc.wantProxy)
			}
		})
	}

	t.Run("显式 AGY_ROTATE_SERVER 始终最高优先", func(t *testing.T) {
		t.Setenv("AGY_ROTATE_SERVER", "http://127.0.0.1:19999/")
		home := t.TempDir()
		t.Setenv("HOME", home)
		dir := filepath.Join(home, ".config", "agy-rotate-docker")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "compose.yaml"), []byte("      AGY_ROTATE_PUBLIC_URL: http://127.0.0.1:18220\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := serverURL(); got != "http://127.0.0.1:19999" {
			t.Fatalf("serverURL() = %q, want http://127.0.0.1:19999", got)
		}
	})
}

func TestInvalidServiceAddressReturnsError(t *testing.T) {
	t.Setenv("AGY_ROTATE_SERVER", "http://127.0.0.1:${PORT}")
	t.Setenv("AGY_ROTATE_PROXY", "127.0.0.1:${PORT}")
	if _, err := fetchCAPEM(t.Context()); err == nil {
		t.Error("地址非法时 fetchCAPEM 应返回错误")
	}
	if err := probeProxyHealth(t.Context()); err == nil {
		t.Error("地址非法时 probeProxyHealth 应返回错误")
	}
}

func TestFetchValidatedCAPEMRejectsForeignCA(t *testing.T) {
	ca, err := certs.LoadOrCreate(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: certs.CommonName},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign}
	der, _ := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	foreign := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})

	for _, c := range []struct {
		name    string
		body    []byte
		wantErr bool
	}{{"本工具生成的 CA", ca.CertPEM(), false}, {"无名称约束的同名 CA", foreign, true}} {
		t.Run(c.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(c.body) }))
			defer srv.Close()
			t.Setenv("AGY_ROTATE_SERVER", srv.URL)
			_, err := fetchValidatedCAPEM(context.Background())
			if (err != nil) != c.wantErr {
				t.Fatalf("err = %v, wantErr %v", err, c.wantErr)
			}
		})
	}
}

func TestFirstCertPEMDropsTrailingCerts(t *testing.T) {
	a, _ := certs.LoadOrCreate(t.TempDir())
	b, _ := certs.LoadOrCreate(t.TempDir())
	both := append(append([]byte{}, a.CertPEM()...), b.CertPEM()...)
	got, err := firstCertPEM(both)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(a.CertPEM()) {
		t.Fatalf("应只保留第一张证书，得到 %d 字节（第一张 %d 字节）", len(got), len(a.CertPEM()))
	}
	if _, err := firstCertPEM([]byte("-----BEGIN EC PRIVATE KEY-----\nAA==\n-----END EC PRIVATE KEY-----\n")); err == nil {
		t.Fatal("非证书 PEM 应报错")
	}
}

func TestCmdShimProtectsThirdPartyWrapperMentioningMarker(t *testing.T) {
	dir := t.TempDir()
	realDir := filepath.Join(dir, "real")
	shimTargetDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(shimTargetDir, 0o755); err != nil {
		t.Fatal(err)
	}
	realAgy := filepath.Join(realDir, "agy")
	if err := os.WriteFile(realAgy, []byte("\x7fELF binary"), 0o755); err != nil {
		t.Fatal(err)
	}

	// 与 internal/googleapi/agy_test.go 同结构的第三方包装脚本，注释里提及 # agy-rotate shim
	foreign := "#!/bin/sh\n# third-party wrapper\n# mentions # agy-rotate shim\nexec '" + realAgy + "' \"$@\"\n"
	shimPath := filepath.Join(shimTargetDir, "agy")
	if err := os.WriteFile(shimPath, []byte(foreign), 0o755); err != nil {
		t.Fatal(err)
	}

	// shim uninstall 必须拒绝并保留原文件内容
	if err := cmdShim(context.Background(), []string{"uninstall", "--dir", shimTargetDir}); err == nil {
		t.Fatal("shim uninstall 误将第三方包装脚本识别为自有 shim")
	}
	got, err := os.ReadFile(shimPath)
	if err != nil || string(got) != foreign {
		t.Fatalf("uninstall 后第三方脚本受损: err=%v got=%q", err, got)
	}

	// shim install（不带 --force）必须拒绝覆盖并保留原文件内容
	if err := cmdShim(context.Background(), []string{"install", "--endpoint", "--dir", shimTargetDir, "--real", realAgy}); err == nil {
		t.Fatal("shim install 无 --force 时不应覆盖第三方包装脚本")
	}
	got, err = os.ReadFile(shimPath)
	if err != nil || string(got) != foreign {
		t.Fatalf("install 失败后第三方脚本受损: err=%v got=%q", err, got)
	}

	// findRealAgy 不应误跳过注释里提及标记的第三方包装脚本
	t.Setenv("PATH", shimTargetDir+string(os.PathListSeparator)+realDir)
	if found, err := findRealAgy(filepath.Join(dir, "other")); err != nil || found != shimPath {
		t.Fatalf("findRealAgy 不应误跳过第三方包装脚本: got=%q err=%v want=%q", found, err, shimPath)
	}

	// 正常生成的自有 shim 应被 findRealAgy 跳过且可被 uninstall 正常删除
	ownDir := filepath.Join(dir, "own")
	if err := cmdShim(context.Background(), []string{"install", "--endpoint", "--dir", ownDir, "--real", realAgy}); err != nil {
		t.Fatalf("安装自有 shim 失败: %v", err)
	}
	t.Setenv("PATH", ownDir+string(os.PathListSeparator)+realDir)
	if found, err := findRealAgy(filepath.Join(dir, "other")); err != nil || found != realAgy {
		t.Fatalf("findRealAgy 应跳过自有 shim 并找到原版 agy: got=%q err=%v want=%q", found, err, realAgy)
	}
	if err := cmdShim(context.Background(), []string{"uninstall", "--dir", ownDir}); err != nil {
		t.Fatalf("卸载自有 shim 失败: %v", err)
	}
	if _, err := os.Stat(filepath.Join(ownDir, "agy")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("自有 shim 卸载后仍存在: err=%v", err)
	}
}

func captureCmdSetup(t *testing.T, args []string) (string, error) {
	t.Helper()
	origStdout := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	os.Stdout = w
	defer func() { os.Stdout = origStdout }()
	runErr := cmdSetup(context.Background(), args)
	_ = w.Close()
	os.Stdout = origStdout
	out, readErr := io.ReadAll(r)
	if readErr != nil {
		t.Fatal(readErr)
	}
	return string(out), runErr
}

func TestCmdSetupLocalModeResetsRemotePublicURL(t *testing.T) {
	setupEnv := func(t *testing.T) (string, string) {
		t.Helper()
		home := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("PATH", t.TempDir())
		t.Setenv("AGY_ROTATE_SERVER", "")
		t.Setenv("AGY_ROTATE_PROXY", "")
		t.Setenv("AGY_ROTATE_PUBLIC_URL", "")
		t.Setenv("AGY_ROTATE_REMOTE_ENABLED", "")
		t.Setenv("AGY_ROTATE_WEB_PORT", "")
		t.Setenv("AGY_ROTATE_PROXY_PORT", "")
		t.Setenv("AGY_ROTATE_WEB_BIND", "")
		t.Setenv("AGY_ROTATE_PROXY_BIND", "")
		t.Setenv("AGY_ROTATE_CLIENT_SECRET", "test-secret")
		dir := filepath.Join(home, ".config", "agy-rotate-docker")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := writeEnvFile(filepath.Join(dir, ".env"), map[string]string{
			"AGY_ROTATE_CLIENT_ID":     "test-client-id",
			"AGY_ROTATE_CLIENT_SECRET": "test-secret",
		}); err != nil {
			t.Fatal(err)
		}
		return home, dir
	}

	t.Run("全生命周期切换：新本机 -> 中心 -> 本机默认（含 shell 导出旧中心地址）-> 本机显式地址 -> 中心复跑", func(t *testing.T) {
		_, dir := setupEnv(t)

		// 1. 新目录本机默认（即使 shell 导出旧 AGY_ROTATE_PUBLIC_URL 也不污染本机模式）
		t.Setenv("AGY_ROTATE_PUBLIC_URL", "https://stale-shell.example.test")
		out, err := captureCmdSetup(t, []string{"--dir", dir, "--web-port", "18220"})
		if err != nil {
			t.Fatalf("fresh local setup: %v", err)
		}
		if !strings.Contains(out, "http://127.0.0.1:18220") {
			t.Fatalf("fresh local stdout missing dashboard URL:\n%s", out)
		}
		if got := serverURL(); got != "http://127.0.0.1:18220" {
			t.Fatalf("fresh local serverURL() = %q, want http://127.0.0.1:18220", got)
		}

		// 2. 切到远程中心模式（含路径中的 $ 字符，验证 Compose 转义与 serverURL 还原一致）
		t.Setenv("AGY_ROTATE_PUBLIC_URL", "")
		out, err = captureCmdSetup(t, []string{
			"--dir", dir, "--remote", "--public-url", "HTTPS://gateway.example.test/app$v1/", "--admin-password", "secret-pass", "--web-port", "18120",
		})
		if err != nil {
			t.Fatalf("remote setup: %v", err)
		}
		if !strings.Contains(out, "https://gateway.example.test/app$v1") {
			t.Fatalf("remote stdout missing normalized URL:\n%s", out)
		}
		remoteEnv := readEnvFile(filepath.Join(dir, ".env"))
		savedHash := remoteEnv["AGY_ROTATE_ADMIN_PASSWORD_HASH"]
		savedBoot := remoteEnv["AGY_ROTATE_BOOTSTRAP_TOKEN"]
		if savedHash == "" || savedBoot == "" {
			t.Fatalf("remote credentials missing: hash=%q boot=%q", savedHash, savedBoot)
		}
		if got := serverURL(); got != "https://gateway.example.test/app$v1" {
			t.Fatalf("remote serverURL() = %q", got)
		}

		// 3. 切回本机模式（未传 --public-url 且 shell 仍导出旧远程地址）：清除 .env 残留，保留远程凭据，compose/serverURL/提示一致指向本机端口
		t.Setenv("AGY_ROTATE_PUBLIC_URL", "https://gateway.example.test/app$v1")
		out, err = captureCmdSetup(t, []string{"--dir", dir, "--remote=false", "--web-port", "18220"})
		if err != nil {
			t.Fatalf("switch to local default: %v", err)
		}
		if !strings.Contains(out, "http://127.0.0.1:18220") {
			t.Fatalf("local default stdout missing http://127.0.0.1:18220:\n%s", out)
		}
		env := readEnvFile(filepath.Join(dir, ".env"))
		if env["AGY_ROTATE_REMOTE_ENABLED"] != "false" {
			t.Fatalf("AGY_ROTATE_REMOTE_ENABLED = %q, want false", env["AGY_ROTATE_REMOTE_ENABLED"])
		}
		if _, exists := env["AGY_ROTATE_PUBLIC_URL"]; exists {
			t.Fatalf("本机模式 .env 不应残留 AGY_ROTATE_PUBLIC_URL=%q", env["AGY_ROTATE_PUBLIC_URL"])
		}
		if env["AGY_ROTATE_ADMIN_PASSWORD_HASH"] != savedHash || env["AGY_ROTATE_BOOTSTRAP_TOKEN"] != savedBoot {
			t.Fatalf("切回本机模式不应丢失已保存的管理员哈希或注册 token")
		}
		compose, err := os.ReadFile(filepath.Join(dir, "compose.yaml"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(compose), "AGY_ROTATE_PUBLIC_URL: http://127.0.0.1:18220") || !strings.Contains(string(compose), "AGY_ROTATE_REMOTE_ENABLED: false") {
			t.Fatalf("unexpected compose.yaml:\n%s", compose)
		}
		if got := serverURL(); got != "http://127.0.0.1:18220" {
			t.Fatalf("local default serverURL() = %q, want http://127.0.0.1:18220", got)
		}

		// 4. 本机模式显式指定 --public-url（127.0.0.1、含 $ 与末尾冒号、含末尾撇号）
		for _, tc := range []struct {
			flagVal     string
			wantURL     string
			wantCompose string
		}{
			{"http://127.0.0.1:18220/", "http://127.0.0.1:18220", "AGY_ROTATE_PUBLIC_URL: http://127.0.0.1:18220"},
			{"HTTP://localhost:18220/sub$1/", "http://localhost:18220/sub$1", "AGY_ROTATE_PUBLIC_URL: http://localhost:18220/sub$$1"},
			{"http://localhost:18220/sub$1:", "http://localhost:18220/sub$1:", "AGY_ROTATE_PUBLIC_URL: 'http://localhost:18220/sub$$1:'"},
			{"http://localhost:18220/a'", "http://localhost:18220/a'", "AGY_ROTATE_PUBLIC_URL: 'http://localhost:18220/a'''"},
		} {
			out, err = captureCmdSetup(t, []string{
				"--dir", dir, "--remote=false", "--web-port", "18220", "--public-url", tc.flagVal,
			})
			if err != nil {
				t.Fatalf("local explicit %q: %v", tc.flagVal, err)
			}
			if !strings.Contains(out, tc.wantURL) {
				t.Fatalf("local explicit stdout missing %q:\n%s", tc.wantURL, out)
			}
			if _, exists := readEnvFile(filepath.Join(dir, ".env"))["AGY_ROTATE_PUBLIC_URL"]; exists {
				t.Fatalf("本机模式显式 --public-url 后 .env 不应残留 AGY_ROTATE_PUBLIC_URL")
			}
			compose, err = os.ReadFile(filepath.Join(dir, "compose.yaml"))
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(compose), tc.wantCompose) {
				t.Fatalf("compose.yaml missing %q:\n%s", tc.wantCompose, compose)
			}
			if got := serverURL(); got != tc.wantURL {
				t.Fatalf("serverURL() = %q, want %q", got, tc.wantURL)
			}
		}

		// 5. 切回远程模式并省略 --public-url 复跑：对 .env 中手工写入的非规范远程地址自动规整，同时保留凭据
		t.Setenv("AGY_ROTATE_PUBLIC_URL", "")
		seeded := readEnvFile(filepath.Join(dir, ".env"))
		seeded["AGY_ROTATE_PUBLIC_URL"] = "HTTPS://gw2.example.test///"
		if err := writeEnvFile(filepath.Join(dir, ".env"), seeded); err != nil {
			t.Fatal(err)
		}
		out, err = captureCmdSetup(t, []string{"--dir", dir, "--remote"})
		if err != nil {
			t.Fatalf("re-run remote without --public-url: %v", err)
		}
		if !strings.Contains(out, "https://gw2.example.test") {
			t.Fatalf("re-run remote stdout missing https://gw2.example.test:\n%s", out)
		}
		env = readEnvFile(filepath.Join(dir, ".env"))
		if env["AGY_ROTATE_PUBLIC_URL"] != "https://gw2.example.test" || env["AGY_ROTATE_ADMIN_PASSWORD_HASH"] != savedHash || env["AGY_ROTATE_BOOTSTRAP_TOKEN"] != savedBoot {
			t.Fatalf("re-run remote env mismatch: %#v", env)
		}
		compose, err = os.ReadFile(filepath.Join(dir, "compose.yaml"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(compose), "AGY_ROTATE_PUBLIC_URL: https://gw2.example.test\n") {
			t.Fatalf("re-run remote compose.yaml not normalized:\n%s", compose)
		}
		if got := serverURL(); got != "https://gw2.example.test" {
			t.Fatalf("re-run remote serverURL() = %q", got)
		}
	})

	t.Run("非法 --public-url 返回明确错误", func(t *testing.T) {
		_, dir := setupEnv(t)
		for _, bad := range []string{
			"///",
			"localhost:18220",
			"ftp://gateway.example.test",
			"https://",
			"http://:18220",
			"\nhttp://127.0.0.1:18220",
			"http://127.0.0.1:18220\nFOO: bar",
			"http://127.0.0.1:18220/q?a=\u0085b",
			"http://127.0.0.1:18220/q?a=\u2028b",
			"http://127.0.0.1:18220 # comment",
		} {
			if _, err := captureCmdSetup(t, []string{"--dir", dir, "--remote=false", "--public-url", bad}); err == nil {
				t.Errorf("cmdSetup(--public-url %q) should fail", bad)
			}
		}
	})
}

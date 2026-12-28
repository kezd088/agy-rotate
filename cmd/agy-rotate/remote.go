package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/deploy"
	"github.com/riba2534/agy-rotate/internal/certs"
	"github.com/riba2534/agy-rotate/internal/client"
	"github.com/riba2534/agy-rotate/internal/upstream"
)

func cmdClient(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("用法：agy-rotate client install|uninstall|status")
	}
	switch args[0] {
	case "install":
		return cmdClientInstall(ctx, args[1:])
	case "uninstall":
		return cmdClientUninstall(ctx)
	case "status":
		return cmdClientStatus(ctx)
	default:
		return fmt.Errorf("未知 client 操作 %q", args[0])
	}
}

func cmdClientInstall(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("client install", flag.ContinueOnError)
	server := fs.String("server", strings.TrimRight(os.Getenv("AGY_ROTATE_REMOTE_SERVER"), "/"), "中心网关地址")
	token := fs.String("token", "", "一次性注册 token")
	stdin := fs.Bool("token-stdin", false, "从标准输入读取一次性注册 token")
	name := fs.String("name", "", "机器名称")
	real := fs.String("real", "", "原版 agy 路径")
	dir := fs.String("dir", shimDir(), "shim 安装目录")
	endpoint := fs.Bool("endpoint", false, "终端通过 CLOUD_CODE_URL 接入本地 agent，跳过 CA 安装")
	upstreamProxy := fs.String("upstream-proxy", "", "连接中心用的 HTTP 代理，如 http://127.0.0.1:7890，省略时直连")
	if err := fs.Parse(args); err != nil {
		return err
	}
	*server = strings.TrimSpace(*server)
	if *server == "" {
		return errors.New("client install: 需要 --server")
	}
	if err := checkServerURL(*server); err != nil {
		return fmt.Errorf("client install: %w", err)
	}
	// 经代理时明文请求会把机器 token 暴露给代理和它之后的链路
	if *upstreamProxy != "" && !strings.HasPrefix(*server, "https://") {
		return errors.New("client install: 使用 --upstream-proxy 时中心地址必须是 HTTPS")
	}
	hc, err := remoteHTTP(*upstreamProxy)
	if err != nil {
		return fmt.Errorf("client install: %w", err)
	}
	if *stdin {
		b, err := io.ReadAll(io.LimitReader(os.Stdin, 16<<10))
		if err != nil {
			return err
		}
		*token = strings.TrimSpace(string(b))
	}
	if strings.TrimSpace(*token) == "" {
		return errors.New("client install: 需要 --token 或 --token-stdin")
	}
	if *name == "" {
		*name, _ = os.Hostname()
	}
	path := filepath.Join(*dir, "agy")
	realAgy, err := shimRealAgy(path, *real)
	if err != nil {
		return err
	}
	var out struct {
		MachineID    string `json:"machine_id"`
		MachineToken string `json:"machine_token"`
	}
	if err := remoteRegister(ctx, hc, *server, *token, *name, &out); err != nil {
		return err
	}
	if out.MachineID == "" || out.MachineToken == "" {
		return errors.New("client install: 注册响应缺少 machine_id 或 machine_token")
	}
	if err := client.Save(client.Config{Server: *server, MachineID: out.MachineID, Name: *name, UpstreamProxy: *upstreamProxy}, out.MachineToken); err != nil {
		return err
	}
	mode := "direct"
	if *endpoint {
		mode = deploy.TerminalModeEndpoint
	} else {
		if _, err := certs.LoadOrCreate(client.Dir()); err != nil {
			return err
		}
		if err := prepareClientCABundle(client.Dir()); err != nil {
			fmt.Fprintf(os.Stderr, "警告：无法生成客户端 CA bundle：%v\n", err)
		}
		if err := trustClientCA(filepath.Join(client.Dir(), "ca.pem")); err != nil {
			fmt.Fprintf(os.Stderr, "警告：无法自动信任本机 CA：%v\n请手动信任 %s\n", err, filepath.Join(client.Dir(), "ca.pem"))
		}
	}
	binary, err := os.Executable()
	if err != nil {
		return err
	}
	script, err := deploy.Shim(deploy.ShimParams{RealAgy: realAgy, ProxyAddr: proxyAddr(), TerminalMode: mode, RemoteMode: true, ClientConfigDir: client.Dir(), AgentBinary: binary})
	if err != nil {
		return err
	}
	if _, err := os.Stat(path); err == nil && !isOurShim(path) {
		return fmt.Errorf("%s 已存在且不是 agy-rotate 生成的", path)
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(*dir, 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		return err
	}
	fmt.Printf("已注册机器 %s，配置保存在 %s\n已安装远程 agy shim %s\n", out.MachineID, client.Dir(), path)
	return nil
}

// prepareClientCABundle 为无法写入系统信任库的 macOS 客户端准备一个
// 包含系统根证书和 agy-rotate 本地 CA 的 PEM bundle。shim 只在远程模式
// 下使用它，不影响原版 agy 的其他直接连接。
func prepareClientCABundle(dir string) error {
	ca, err := os.ReadFile(filepath.Join(dir, "ca.pem"))
	if err != nil {
		return err
	}
	paths := []string{
		"/etc/ssl/cert.pem",
		"/etc/ssl/certs/ca-certificates.crt",
		"/etc/pki/tls/certs/ca-bundle.crt",
	}
	var roots []byte
	for _, path := range paths {
		roots, err = os.ReadFile(path)
		if err == nil && len(roots) > 0 {
			break
		}
	}
	if len(roots) == 0 {
		return fmt.Errorf("找不到系统 CA bundle")
	}
	bundle := make([]byte, 0, len(roots)+len(ca)+1)
	bundle = append(bundle, roots...)
	if bundle[len(bundle)-1] != '\n' {
		bundle = append(bundle, '\n')
	}
	bundle = append(bundle, ca...)
	return os.WriteFile(filepath.Join(dir, "ca-bundle.pem"), bundle, 0o600)
}

// checkServerURL 要求中心地址使用 HTTPS，只有本机地址可以用 HTTP。
func checkServerURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" {
		return errors.New("中心网关地址无效")
	}
	switch h := u.Hostname(); {
	case u.Scheme == "https":
		return nil
	case u.Scheme == "http" && (h == "127.0.0.1" || h == "localhost"):
		return nil
	}
	return errors.New("远程网关必须使用 HTTPS")
}

func remoteRegister(ctx context.Context, hc *http.Client, server, token, name string, out any) error {
	b, _ := json.Marshal(map[string]string{"token": strings.TrimSpace(token), "name": strings.TrimSpace(name)})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(server, "/")+"/gateway/v1/register", bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := hc.Do(req)
	if err != nil {
		return fmt.Errorf("连接中心网关失败：%w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("注册失败：HTTP %d %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("注册响应格式错误：%w", err)
	}
	return nil
}

func cmdClientUninstall(_ context.Context) error {
	path := filepath.Join(shimDir(), "agy")
	if isOurShim(path) {
		if err := os.Remove(path); err != nil {
			return err
		}
		fmt.Println("已删除", path)
	}
	if err := client.Clear(); err != nil {
		return err
	}
	fmt.Println("已清理远程客户端配置")
	return nil
}

func cmdClientStatus(ctx context.Context) error {
	cfg, token, err := client.Load()
	if err != nil {
		return fmt.Errorf("读取客户端配置：%w", err)
	}
	hc, err := remoteHTTP(cfg.UpstreamProxy)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.Server+"/gateway/v1/heartbeat", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	body := strings.TrimSpace(string(raw))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("检查机器状态失败：HTTP %d %s", resp.StatusCode, body)
	}
	var out struct {
		OK        bool   `json:"ok"`
		MachineID string `json:"machine_id"`
	}
	if err != nil {
		return fmt.Errorf("读取心跳响应：%w", err)
	}
	if json.Unmarshal(raw, &out) != nil || !out.OK || out.MachineID == "" {
		return errors.New("中心网关心跳响应无效")
	}
	if out.MachineID != cfg.MachineID {
		return errors.New("中心网关返回的机器 ID 与本地配置不一致")
	}
	fmt.Printf("中心：%s\n机器：%s\n状态：%s\n", cfg.Server, cfg.MachineID, body)
	return nil
}

func cmdAgent(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("agent", flag.ContinueOnError)
	server := fs.String("server", "", "中心网关地址")
	tokenFile := fs.String("token-file", "", "机器 token 文件")
	session := fs.String("session", "", "会话 ID")
	listen := fs.String("listen", "127.0.0.1:0", "本地监听地址")
	caDir := fs.String("ca-dir", client.Dir(), "本地 CA 和客户端配置目录")
	if err := fs.Parse(args); err != nil {
		return err
	}
	cfg, token, loadErr := client.Load()
	if loadErr == nil {
		if *server == "" {
			*server = cfg.Server
		}
		if *tokenFile == "" && strings.TrimRight(strings.TrimSpace(*server), "/") != cfg.Server {
			// 已保存的机器 token 只属于已保存的中心，不发给别的地址。
			return fmt.Errorf("agent: --server 不是已注册的中心 %s，需要用 --token-file 指定对应的 token", cfg.Server)
		}
		if *tokenFile == "" {
			*tokenFile = client.TokenPath()
		}
	}
	if *tokenFile != "" {
		// 读不出来就报错：继续用已保存的 token 会把它发给 --server 指定的地址。
		b, err := os.ReadFile(*tokenFile)
		if err != nil {
			return fmt.Errorf("agent: 读取 token 文件：%w", err)
		}
		token = strings.TrimSpace(string(b))
	}
	if *server == "" || token == "" {
		if loadErr != nil {
			return fmt.Errorf("读取客户端配置：%w", loadErr)
		}
		return errors.New("agent: 缺少 server 或 token")
	}
	if *session == "" {
		var err error
		*session, err = client.NewSessionID()
		if err != nil {
			return err
		}
	}
	dial, err := upstream.Dialer(cfg.UpstreamProxy)
	if err != nil {
		return err
	}
	a, err := client.NewAgent(client.AgentConfig{Server: *server, Token: token, Session: *session, Listen: *listen, CADir: *caDir, Dial: dial})
	if err != nil {
		return err
	}
	return a.ListenAndServe(ctx)
}

// remoteHTTP 返回访问中心用的客户端，proxy 为空时直连。
func remoteHTTP(proxy string) (*http.Client, error) {
	dial, err := upstream.Dialer(proxy)
	if err != nil {
		return nil, err
	}
	return &http.Client{Timeout: 60 * time.Second, Transport: &http.Transport{Proxy: nil, DialContext: dial, ForceAttemptHTTP2: true}}, nil
}

func trustClientCA(path string) error {
	switch runtime.GOOS {
	case "darwin":
		home, err := os.UserHomeDir()
		if err != nil {
			return err
		}
		return exec.Command("security", "add-trusted-cert", "-d", "-r", "trustRoot", "-k", filepath.Join(home, "Library", "Keychains", "login.keychain-db"), path).Run()
	case "linux":
		if _, err := os.Stat("/usr/local/share/ca-certificates"); err != nil {
			return errors.New("没有系统 CA 目录，需要手动安装")
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		dst := "/usr/local/share/ca-certificates/agy-rotate-client.crt"
		if err := os.WriteFile(dst, b, 0o644); err != nil {
			return err
		}
		return exec.Command("update-ca-certificates").Run()
	default:
		return errors.New("当前操作系统不支持自动信任 CA")
	}
}

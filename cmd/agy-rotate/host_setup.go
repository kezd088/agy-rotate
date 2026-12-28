package main

import (
	"cmp"
	"context"
	"errors"
	"flag"
	"fmt"
	"github.com/riba2534/agy-rotate/deploy"
	"github.com/riba2534/agy-rotate/internal/auth"
	"github.com/riba2534/agy-rotate/internal/certs"
	"github.com/riba2534/agy-rotate/internal/fsutil"
	"github.com/riba2534/agy-rotate/internal/gateway"
	"github.com/riba2534/agy-rotate/internal/googleapi"
	"github.com/riba2534/agy-rotate/internal/oauthprofile"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

func cmdSetup(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("setup", flag.ExitOnError)
	dir := fs.String("dir", filepath.Join(homeDir(), ".config", "agy-rotate-docker"), "部署目录")
	image := fs.String("image", "agy-rotate:local", "镜像名")
	tz := fs.String("tz", "Asia/Singapore", "容器时区")
	remote := fs.Bool("remote", envBool("AGY_ROTATE_REMOTE_ENABLED", false), "启用中心远程网关")
	publicURL := fs.String("public-url", envOr("AGY_ROTATE_PUBLIC_URL", ""), "中心网关公开 HTTPS 地址")
	adminPassword := fs.String("admin-password", "", "管理员初始密码（只用于生成哈希）")
	bootstrapToken := fs.String("bootstrap-token", "", "机器注册 token，省略时自动生成")
	webPort := fs.Int("web-port", envInt("AGY_ROTATE_WEB_PORT", defaultWebPort), "看板端口")
	proxyPort := fs.Int("proxy-port", envInt("AGY_ROTATE_PROXY_PORT", defaultProxyPort), "代理端口")
	webBind := fs.String("web-bind", envOr("AGY_ROTATE_WEB_BIND", "127.0.0.1"), "看板宿主机绑定地址")
	proxyBind := fs.String("proxy-bind", envOr("AGY_ROTATE_PROXY_BIND", "127.0.0.1"), "代理宿主机绑定地址")
	_ = fs.Parse(args)
	publicFlagSet := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "public-url" {
			publicFlagSet = true
		}
	})

	if err := os.MkdirAll(filepath.Join(*dir, "data"), 0o700); err != nil {
		return err
	}
	if err := os.Chmod(*dir, 0o700); err != nil {
		return err
	}
	envPath := filepath.Join(*dir, ".env")
	env := readEnvFile(envPath)
	secret := env["AGY_ROTATE_CLIENT_SECRET"]
	clientID := strings.TrimSpace(env["AGY_ROTATE_CLIENT_ID"])
	switch {
	case secret != "":
		fmt.Println("沿用 .env 里已有的 client secret")
	case os.Getenv("AGY_ROTATE_CLIENT_SECRET") != "":
		secret = os.Getenv("AGY_ROTATE_CLIENT_SECRET")
		fmt.Println("使用环境变量 AGY_ROTATE_CLIENT_SECRET")
	default:
		// FindAgyBinary 会跳过本工具生成的 shim，保留位于 ~/.local/bin 等目录里的原版 agy，
		// 也不再改动进程级 PATH。
		bin, err := googleapi.FindAgyBinary()
		if err != nil {
			return fmt.Errorf("找不到 agy，无法探测 client secret（也可以设置环境变量 AGY_ROTATE_CLIENT_SECRET）：%w", err)
		}
		fmt.Println("从 agy 二进制探测 OAuth client profile：", bin)
		c := googleapi.New("")
		profile, profileErr := oauthprofile.Discover(ctx, c.HTTP, c.TokenURL, bin)
		if profileErr == nil {
			secret, clientID = profile.ClientSecret, profile.ClientID
			fmt.Println("已找到新的 OAuth client profile")
		} else {
			secret, err = googleapi.DiscoverSecret(ctx, c.HTTP, c.TokenURL, bin)
			if err != nil {
				return fmt.Errorf("探测 OAuth client profile 失败：%v；探测旧 client secret 也失败：%w", profileErr, err)
			}
			fmt.Println("未找到新的 client ID，沿用默认 client ID")
		}
	}
	// 已有完整 profile 时必须保留它：账号库里的 refresh_token 与签发它的
	// OAuth client 绑定，静默切到当前 agy 的新 client 会让所有旧 token
	// 在 access token 过期后统一返回 unauthorized_client。只有缺少一半
	// profile 时才从当前 agy 补齐。
	if secret == "" || clientID == "" {
		if bin, findErr := googleapi.FindAgyBinary(); findErr == nil {
			c := googleapi.New("")
			if profile, profileErr := oauthprofile.Discover(ctx, c.HTTP, c.TokenURL, bin); profileErr == nil {
				secret, clientID = profile.ClientSecret, profile.ClientID
				fmt.Println("已根据当前 agy 更新 OAuth client profile")
			}
		}
	}
	env["AGY_ROTATE_CLIENT_SECRET"] = secret
	if clientID != "" {
		env["AGY_ROTATE_CLIENT_ID"] = clientID
	}
	env["AGY_ROTATE_UID"] = strconv.Itoa(os.Getuid())
	env["AGY_ROTATE_GID"] = strconv.Itoa(os.Getgid())
	var composePublicURL string
	if *remote {
		env["AGY_ROTATE_REMOTE_ENABLED"] = "true"
		// 没有指定时沿用 .env 里已有的公开地址
		public, err := normalizePublicURL(cmp.Or(strings.TrimSpace(*publicURL), env["AGY_ROTATE_PUBLIC_URL"]))
		if err != nil {
			return err
		}
		if public != "" {
			env["AGY_ROTATE_PUBLIC_URL"] = public
		}
		composePublicURL = public
		if strings.TrimSpace(*adminPassword) != "" {
			h, err := auth.HashPassword(*adminPassword)
			if err != nil {
				return fmt.Errorf("生成管理员密码哈希: %w", err)
			}
			env["AGY_ROTATE_ADMIN_PASSWORD_HASH"] = h
			delete(env, "AGY_ROTATE_ADMIN_PASSWORD")
		}
		if strings.TrimSpace(env["AGY_ROTATE_ADMIN_PASSWORD_HASH"]) == "" {
			return errors.New("启用远程网关时需要 --admin-password 或已有 AGY_ROTATE_ADMIN_PASSWORD_HASH")
		}
		if strings.TrimSpace(*bootstrapToken) == "" {
			*bootstrapToken = strings.TrimSpace(env["AGY_ROTATE_BOOTSTRAP_TOKEN"])
		}
		if strings.TrimSpace(*bootstrapToken) == "" {
			generated, genErr := gateway.NewBootstrapToken()
			if genErr != nil {
				return fmt.Errorf("生成机器注册 token: %w", genErr)
			}
			*bootstrapToken = generated
		}
		env["AGY_ROTATE_BOOTSTRAP_TOKEN"] = strings.TrimSpace(*bootstrapToken)
	} else {
		env["AGY_ROTATE_REMOTE_ENABLED"] = "false"
		// 清掉 .env 里原来的中心地址，否则 compose.yaml 和本机命令会继续指向旧中心。
		// 只认命令行传入的 --public-url，不沿用 shell 环境变量里的旧地址。
		if old := env["AGY_ROTATE_PUBLIC_URL"]; old != "" {
			fmt.Printf("已清除 .env 里的公开地址 %s，以后恢复中心模式要重新带上 --public-url\n", old)
		}
		delete(env, "AGY_ROTATE_PUBLIC_URL")
		if publicFlagSet {
			public, err := normalizePublicURL(*publicURL)
			if err != nil {
				return err
			}
			composePublicURL = public
		}
	}
	if err := writeEnvFile(envPath, env); err != nil {
		return err
	}

	compose, err := deploy.Compose(deploy.ComposeParams{
		Image: *image, WebPort: *webPort, ProxyPort: *proxyPort, WebBind: *webBind, ProxyBind: *proxyBind, TZ: *tz,
		PublicURL: composePublicURL, RemoteEnabled: *remote,
		SessionIdle: envOr("AGY_ROTATE_SESSION_IDLE", "30m"), AllowedTargets: envOr("AGY_ROTATE_ALLOWED_TARGETS", certs.DailyHost),
	})
	if err != nil {
		return err
	}
	composePath := filepath.Join(*dir, "compose.yaml")
	if err := fsutil.WriteFile(composePath, []byte(compose), 0o644); err != nil {
		return err
	}
	dashboardURL := composePublicURL
	if dashboardURL == "" {
		dashboardURL = fmt.Sprintf("http://127.0.0.1:%d", *webPort)
	}
	if *remote {
		fmt.Printf("机器注册 token（只显示这一次）：%s\n", env["AGY_ROTATE_BOOTSTRAP_TOKEN"])
	}
	fmt.Printf(`已写入 %s
  compose.yaml、.env（0600）、data/（0700）
下一步：
  1. 在仓库里构建镜像：make image
  2. 启动服务：docker compose -f %s up -d
  3. 导入账号或在看板上添加账号：%s
  4. 安装 agy 包装脚本：agy-rotate shim install
`, *dir, composePath, dashboardURL)
	return nil
}

// publicURLPattern 只接受协议、主机、端口和普通路径，这样写进 .env 和 compose.yaml 时都不用转义。
var publicURLPattern = regexp.MustCompile(`^https?://(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)(:[0-9]+)?(/[A-Za-z0-9._~%/-]*)?$`)

// normalizePublicURL 去掉首尾空白和末尾的斜杠；空值原样返回，表示没有指定。
func normalizePublicURL(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if value != "" && !publicURLPattern.MatchString(value) {
		return "", fmt.Errorf("公开地址 %q 无效：格式应为 https://主机[:端口][/路径]，不能带查询参数和特殊字符", value)
	}
	return strings.TrimRight(value, "/"), nil
}

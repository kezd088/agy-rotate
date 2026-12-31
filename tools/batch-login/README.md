# 批量登录工具（tools/batch-login）

用 Playwright Chromium 逐个账号走完 Google OAuth 授权，把账号加进 agy-rotate 号池。令牌由 agy-rotate 自己接收，本工具不读取、不打印、不保存任何 access/refresh token。

遇到验证码、二次验证、设备确认、账号恢复等页面时**不会绕过**：工具在终端打印提示并保持该账号的浏览器窗口打开，等本人在窗口里处理完，工具自动继续；超过 `--human-timeout` 仍未完成记 `needs_human`。

## 准备（本机，不进 Git）

账号表放 `~/.config/agy-pool/accounts.csv`，权限 0600：

```csv
email,password,recovery_email,note,proxy_url
alice@example.com,账号密码,alice.recovery@example.com,试点-1,
bob@example.com,账号密码,bob.recovery@example.com,试点-2,http://user:pass@proxy-host-1:8080
```

- 列顺序按表头名取，可以调整顺序；支持引号内逗号、`#` 注释行、空行。
- `recovery_email`、`note`、`proxy_url` 可留空；`proxy_url` 列可省略。
- 也可以不写 `proxy_url`，另建代理表 `~/.config/agy-pool/proxies.txt`（每行一个 `http(s)://user:pass@host:port`，`#` 注释），运行时加 `--proxies`，按账号顺序轮流分配。
- 空着 `proxy_url` 且没给代理表/`--proxy` 时直连。
- 状态目录默认 `~/.config/agy-pool/batch-login`（0700）：`ledger.json`（0600）、每个账号独立的浏览器 profile `profiles/<sha256(email) 前 16 位>/`、截图目录。都不进 Git。

## 用法

先确保 agy-rotate 看板服务已启动（默认 `http://127.0.0.1:18120`）：

```bash
export PATH=/Users/kezd/.homebrew/bin:$PATH
agy-rotate serve
```

另开终端：

```bash
# 先只检查 CSV 和看板连接，不开浏览器
node tools/batch-login/login.mjs \
  --accounts ~/.config/agy-pool/accounts.csv \
  --server http://127.0.0.1:18120 \
  --dry-run

# 正式跑（默认 headed 窗口、并发 1、账号间隔 5–15 秒；--resume 默认开启）
node tools/batch-login/login.mjs \
  --accounts ~/.config/agy-pool/accounts.csv \
  --proxies ~/.config/agy-pool/proxies.txt \
  --server http://127.0.0.1:18120
```

常用选项：

| 选项 | 说明 |
|---|---|
| `--concurrency <n>` | 同时登录账号数，1–3，默认 1 最稳 |
| `--only <email,...>` | 只处理这些邮箱 |
| `--human-timeout <秒>` | 等本人完成验证的时长，默认 600 |
| `--account-timeout <秒>` | 单账号自动流程超时，默认 300 |
| `--screenshots` | 失败/需人工时保留截图（截图前清空密码框） |
| `--min-delay` / `--max-delay` | 账号间随机间隔，默认 5 / 15 秒 |
| `--admin-password-file <path>` | 看板开启管理员登录时读密码文件（也可用环境变量 `AGY_ROTATE_ADMIN_PASSWORD`） |
| `--headless` | 无头模式（默认 headed，便于本人接管验证码） |
| `--channel <auto\|chrome\|chromium>` | 浏览器内核，默认 `auto`（有本机 Chrome 用 Chrome）。Playwright 自带的 Chrome for Testing 会被 Google 判「不安全的浏览器」拒绝登录 |
| `--warmup` | 首登养号：不连看板、不走 OAuth，用同一 profile 和代理直接登录 `accounts.google.com` |

运行中断或失败后再跑同一条命令即可：`success` 的跳过，`needs_human` / `failed` / 待处理的重试。按 Ctrl+C 会关闭浏览器并保存 ledger。

## 首登养号（`--warmup`）

新买的底号先做一次普通 Google 登录，不要首登就走第三方 OAuth：

```bash
node tools/batch-login/login.mjs \
  --accounts ~/.config/agy-pool/accounts.csv \
  --proxies ~/.config/agy-pool/proxies.us.txt \
  --warmup
```

- 不开看板、不调 `/api/login`，用该账号已有的独立 profile（`profiles/<邮箱哈希>/`）和固定代理打开 `https://accounts.google.com/ServiceLogin?continue=https://myaccount.google.com/`，填邮箱密码后落到 `myaccount.google.com` 记 `warmup_ok`。
- 遇到验证码/二次验证同样停下等本人，完成后自动继续。
- `warmup_ok` 的账号再跑 `--warmup` 会重新处理（可反复养号）；之后跑正式命令走 OAuth 入池。
- 代理要固定到号：在 `accounts.csv` 的 `proxy_url` 列填该号要用的那条，别只靠代理表按顺序轮流分配，以后增删账号会错位。

## 认证模式（自动适配）

- 看板本机免登录模式：`GET /api/auth/me` 返回 404，后续改变状态的请求带 `X-Agy-Rotate: 1`。
- 管理员模式：`GET /api/auth/me` 返回 401/200，使用 `POST /api/auth/login` 登录拿 cookie + csrf，后续带 cookie 和 `X-Agy-CSRF`。

## 需要真号验证的部分

自动化测试全部用本地 fixture（真实 Chromium + 本地假看板/假 Google 页面）验证，没有访问真实 Google。真实 Google 页面的选择器、验证码/二次验证页面识别和 consent 文案需要在本人真账号上跑一次试点确认。

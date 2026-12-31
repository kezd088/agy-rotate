# 批量登录工具（tools/batch-login）

用本机 Chrome 逐个账号走完 Google OAuth 授权，把账号加进 agy-rotate 号池。默认驱动是「本机真实 Google Chrome + 登录助手扩展」在页面内填表，不用 Playwright/CDP 驱动登录页（Google 会拒绝自动化驱动的浏览器）；旧的 Playwright 方式用 `--engine playwright`。令牌由 agy-rotate 自己接收，本工具不读取、不打印、不保存任何 access/refresh token。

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
- 也可以不写 `proxy_url`，另建代理表 `~/.config/agy-pool/proxies.txt`（每行一个 `http(s)://user:pass@host:port`，`#` 注释），运行时加 `--proxies`：一个账号固定用一条，第一次分配后按代理哈希记进 ledger，之后增删账号、重试都不变；代理条数不够或同一出口（host:port）分给两个账号时直接报错退出。
- 登录时这个账号用的代理（CSV 的 `proxy_url`、代理表分到的或 `--proxy`）会一起交给 agy-rotate 的入池接口（`POST /api/login` 的 `proxyUrl`），随账号存进号池，之后换令牌、查额度、对话都走它；一个出口只能绑一个账号，多个账号共用 `--proxy` 会被看板拒绝。
- 空着 `proxy_url` 且没给代理表/`--proxy` 时直连。
- 日志和 ledger 里不出现代理用户名密码：只打印不含凭据的协议、主机和端口，ledger 只存代理地址的 sha256 前 16 位哈希（`proxyHash`）。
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
| `--engine <extension\|playwright>` | 登录驱动，默认 `extension`：本机真实 Chrome + 自写扩展 `extension/` 在 Google 页面内填表，不用 CDP 驱动登录；`playwright` 为旧方式（真实 Google 会拒） |
| `--min-retry-hours <小时>` | 同一账号两次真实登录尝试的最小间隔，默认 24 小时（防频繁起 Chrome 伤账号权重） |
| `--force` | 忽略上面的间隔限制强制重试；确认要试再加 |
| `--channel <auto\|chrome\|chromium>` | 仅 `--engine playwright` 用：浏览器内核，默认 `auto` |
| `--warmup` | 首登养号：不连看板、不走 OAuth，用同一 profile 和代理直接登录 `accounts.google.com` |

运行中断或失败后再跑同一条命令即可：`success` 的跳过；`needs_human` / `failed` / 待处理的重试，但受 `--min-retry-hours` 间隔保护，冷却期内直接跳过（加 `--force` 才试）。按 Ctrl+C 会关闭浏览器并保存 ledger。`--engine extension` 一次只能跑一个账号（固定控制端口 43917）。

## 登录驱动（默认 `extension`）

- 用本机真实 Google Chrome（`/Applications/Google Chrome.app`，`AGY_CHROME_PATH` 可指定别的路径）。Chrome 159 起命令行 `--load-extension` 被忽略（日志：`--load-extension is not allowed in Google Chrome, ignoring.`），不再用 Chrome for Testing（测试版权重低）。
- 扩展靠 profile 里的「未打包扩展」登记加载：`chrome-seed/` 存了一次在 `chrome://extensions` 手动加载 `extension/` 后的空白 profile 种子（`Local State`、`Default/Preferences`、`Default/Secure Preferences`）。工具每次开账号 profile 前把这三个文件抄进去（已有登记就跳过），真 Chrome 启动即自动加载并启用 `extension/`。未打包扩展 ID 由扩展绝对路径算出（当前路径固定为 `ipngnbjabjdlpnegekaigbokachafhnc`），所以**仓库挪路径后要重新生成 `chrome-seed/`**：用空 profile 开真 Chrome → `chrome://extensions` 开发者模式 → 加载已解压的扩展程序选 `extension/` → 关 Chrome → 把这仨文件拷回 `chrome-seed/`，并把新 ID 填进 `extension/background.js` 的 `AGY_HEADERS`。
- 扩展与控制服务的通信：控制服务固定监听 `127.0.0.1:43917`，按请求头 `x-agy-extension: <扩展 ID>` 认证（普通网页跨源带不上这个头）；扩展不能每轮改配置，所以端口写死。端口被占用时该账号记失败并提示「可能另一个登录进程正在跑」。
- 扩展（`extension/`）：`background.js` 经本机控制服务取该账号邮箱密码，`content.js` 在 `accounts.google.com` 页面内用原生 setter 拟人逐字填邮箱/密码、点「下一步」/授权同意；凭据不进仓库也不进日志。
- 账号配了 `totp_secret` 时：两步验证方式选择页自动点「验证器 App / Authenticator app」，在 `#totpPin` 页用本机按密钥算 6 位码填入提交（等同手机验证器，不联网、不接打码）。登录后 Google 若弹 passkey 注册提示页（`/v3/signin/speedbump/passkeyenrollment`），自动点「Not now / 暂不」跳过（不创建通行密钥）。正式 OAuth 时 identifier 页若已按 `login_hint` 预填邮箱，直接点下一步；新版授权页（`/signin/oauth/v3/...`）的同意按钮是「Sign in」，会点它继续。遇图片验证码、辅助邮箱、手机确认、设备确认等页面：扩展停手，终端提示本人到浏览器窗口处理，完成后自动继续；不读取辅助邮箱验证码。
- 带账号密码的出口代理由本地中转 `src/relay.mjs` 补 `Proxy-Authorization`（Chrome 命令行 `--proxy-server` 不支持认证），并固定 `--disable-http2`（这些代理走 HTTP/2 访问 Google 会挂起）。
- macOS 上必须带 `--use-mock-keychain`，否则 Chrome 卡在钥匙串授权、网络服务起不来（页面空白）。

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
- `warmup_ok` 的账号再跑 `--warmup` 会跳过；之后跑正式命令走 OAuth 入池（复用已登录的 profile，不再重新输密码）。
- 代理要固定到号：在 `accounts.csv` 的 `proxy_url` 列填该号要用的那条（最明确）；用代理表时工具会按 ledger 里的 `proxyHash` 固定，但删除 ledger 或换代理表后可能重新分配，所以重要场景仍建议写 CSV 列。

## 认证模式（自动适配）

- 看板本机免登录模式：`GET /api/auth/me` 返回 404，后续改变状态的请求带 `X-Agy-Rotate: 1`。
- 管理员模式：`GET /api/auth/me` 返回 401/200，使用 `POST /api/auth/login` 登录拿 cookie + csrf，后续带 cookie 和 `X-Agy-CSRF`。

## 需要真号验证的部分

自动化测试全部用本地 fixture（Playwright Chromium / 真实 Chrome + `chrome-seed/` + 本地假看板/假 Google 页面）验证。

2026-12-31 已在真号上实测：真实 Chrome + `chrome-seed/` 自动填邮箱/密码、TOTP 登录到 `warmup_ok`，以及正式 OAuth 走完新版授权页入池（`status=active`）。

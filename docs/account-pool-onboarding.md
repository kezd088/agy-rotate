# 首期操作说明：把账号接入 agy 号池并对外提供模型 API

## 1. 准备账号表和代理表（本机，不进 Git）

目录 `~/.config/agy-pool`（权限 0700）已建好：

- `accounts.csv`（0600）：`email,password,recovery_email,note,proxy_url`。先填 3–5 个试点账号，跑通后再放量；列顺序按表头名取，`recovery_email` / `note` / `proxy_url` 可留空。
- `proxies.txt`（0600）：每行一个 `http(s)://user:pass@host:port`，给没有 `proxy_url` 的账号按顺序轮流分配。账号表填了 `proxy_url` 时以账号表为准；两边都空就直连。
- `proxies.us.txt`（0600）：出口归属地为 US 的 170 条（2026-12-31 实测）；新号用美区出口，放量前建议把选中的代理写进账号表 `proxy_url` 固定绑定。

格式细节和全部选项见 `tools/batch-login/README.md`。

## 2. 启动 agy-rotate 看板并开启对外模型 API

```bash
export PATH=/Users/kezd/.homebrew/bin:$PATH
export AGY_ROTATE_API_KEYS='换成一串只给调用方用的服务 Key'
# 可选：覆盖 /v1/models 返回的模型列表
# export AGY_ROTATE_MODELS='gemini-helium-high,gemini-4-hydrogen-high'
agy-rotate serve
```

- 看板默认 `http://127.0.0.1:18120`，代理默认 `127.0.0.1:18121`；OAuth 回调基于 `AGY_ROTATE_PUBLIC_URL`（默认 `http://127.0.0.1:18120`）。
- 如果看板开了管理员密码，批量登录时用 `--admin-password-file ~/.config/agy-pool/admin.pw`（文件 0600）或环境变量 `AGY_ROTATE_ADMIN_PASSWORD`。
- 服务 Key 给 100xMCP 等调用方，调用方式见 `docs/public-api.md`。不要把服务 Key、账号密码写进仓库。

## 3. 用批量登录工具把账号加进号池

先 dry-run 检查 CSV 和看板连接（不开浏览器）：

```bash
node tools/batch-login/login.mjs \
  --accounts ~/.config/agy-pool/accounts.csv \
  --proxies ~/.config/agy-pool/proxies.txt \
  --server http://127.0.0.1:18120 \
  --dry-run
```

正式跑（默认 headed 窗口、并发 1、账号间随机等 5–15 秒；`--resume` 默认开启）：

```bash
node tools/batch-login/login.mjs \
  --accounts ~/.config/agy-pool/accounts.csv \
  --proxies ~/.config/agy-pool/proxies.txt \
  --server http://127.0.0.1:18120
```

### 人工接管验证码 / 二次验证

工具遇到 challenge / 验证码 / 两步验证 / 辅助邮箱确认等页面时：

1. 终端打印 `[human] <邮箱>: 需要本人在这台机器的浏览器窗口里完成验证，完成后工具会自动继续`；
2. 该账号的 Chromium 窗口保持打开，并停在该页面（工具不点「试试其他方式」、不填验证码、不读辅助邮箱）；
3. 本人在这个窗口里完成验证；页面离开 challenge 后工具自动接着点授权同意并等待服务端加号；
4. 超过 `--human-timeout`（默认 600 秒）未完成记 `needs_human`，关闭该窗口，继续其它账号；下次运行同一命令会重试。

工具不读、不打印、不落盘 access/refresh token；令牌由 agy-rotate 在 `/oauth-callback` 里自己换取并入库。

## 4. 验证账号是否入池

- 看板：打开 `http://127.0.0.1:18120`，或在免登录模式下：

```bash
curl -s http://127.0.0.1:18120/api/state | head -c 800
```

- 工具状态：`~/.config/agy-pool/batch-login/ledger.json` 里每个账号应变为 `success`，`account.status` 是服务端返回的账号状态，`hasValidationUrl` 表示是否需要进一步验证。
- 模型接口：`GET /v1/models` 用服务 Key 能返回模型列表；`POST /v1/chat/completions` 用池里的账号走真实模型回复（真实账号链路需本人真号联调确认）。

## 5. 试点顺序建议

1. 先 1 个已有账号确认看板服务和 `/v1/models` 正常；
2. 再用 3–5 个可批量登录账号 + 3–5 个出口代理跑批量登录，确认普通流和人工接管都能入池；
3. 用 1 个账号发一次真实对话请求，确认真实上游响应格式与错误转换；
4. 放量前再按 `PLAN.md` 的 500 并发分阶段压测。

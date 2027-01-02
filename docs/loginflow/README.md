# LoginFlow：登录-获取 cookie 抽象与 dash 嵌入（2027-01-02）

## 抽象（internal/loginflow）

`Adapter` 接口：`StartAttempt -> 用户在自己浏览器完成登录 -> Capture -> Validate(auth_check/邮箱识别/quota 回读) -> Store(vault 密文) -> Inject(daemon 只收 cred ref) -> Canary 真行`。
通用层不写死 provider 字段；Muse 是首 adapter（`MuseAdapter`，域 `.muse.ai` / `.meta.com`，
校验 `POST https://muse.ai/api/auth/check {}`，与 daemon `auth_check` 同口径；邮箱先取响应、
再从 JWT 形 cookie 的 claims 派生，仅作展示，鉴权以 auth/check 为准）。

## Capture 三通道（统一解析 ParseCapture）

1. 粘贴导入：JSON 数组（Get cookies.txt LOCALLY 的 JSON 导出）/ Netscape cookies.txt /
   Cookie 请求头，自动识别；域名过滤只留 provider 域；过期 cookie 剔除，全过期报 `step=expired`，
   无 provider 域报 `step=domain`，格式坏报 `step=format`。
2. bookmarklet：dash 页面链接，`document.cookie` 复制到剪贴板后回 dash 粘贴，**不发任何网络请求**。
   边界：HttpOnly cookie 对 `document.cookie` 不可见，Muse session cookie 多为 HttpOnly，
   bookmarklet 单独通常抓不全——这是现实限制，不假装可用，缺失时走导出指引。
   浏览器扩展最小版在 `extension/`（chrome.cookies API 可读 HttpOnly，同样只复制到剪贴板、
   不外发；需开发者模式加载未打包扩展，权限仅 cookies + muse.ai/meta.com 域）。
3. 手动导出指引：内嵌 dash 页面（Get cookies.txt LOCALLY 步骤）。

Google OAuth 内嵌登录现实：Google 拦截 WebView/iframe 内 OAuth（disallowed_useragent），
dash 不托管登录表单；用户在自己浏览器登录后导出 cookie，是唯一可靠通道。

## 存储根治

cookie 只进 cred-broker vault 密文：`kind=login-session`，`ops=[inject]`，
`hosts=[.muse.ai,.meta.com]`，`consumers=[account-node-daemon]`。
resolve 白名单：仅 actor=consumer=account-node-daemon 且 host 在 policy 内，经 0600 admin socket，
每次审计；dash 能存不能读回；lane capability 平面拒绝该 kind。
daemon `accounts.json` 只存 `cred_ref`（+uuid/alias/auth/quota），明文 `cookie_header` 落盘消除：
旧文件含明文时 daemon 加载后立即重写为 ref-only（cookie 只留内存，重启后经 broker resolve 恢复；
无 ref 的旧行标记 needs_auth 需重新粘贴）。迁移脚本 `scripts/loginflow/migrate_accounts.py`
把存量明文逐个走 dash LoginFlow 入 vault 后擦除原文件 cookie 字段。

## 生命周期四问（S7）

- 谁注册：admin 在 dash 粘贴，dash 经 vault 注册，daemon 收 ref。
- 谁移除：dash 删除按钮 -> vault delete + daemon DELETE + 注册表删行（顺序固定，失败停在注册表之前）。
- 移除后呈现：列表无该行；无账号时中性空态「尚无登录账号」，不显 Error。
- 恢复/轮换：重新粘贴新 cookie，同邮箱覆盖同一 vault 条目（replace）与 daemon 行；
  cookie 过期 canary/auth 失败标 `needs_auth` 不删行，等用户重新粘贴。

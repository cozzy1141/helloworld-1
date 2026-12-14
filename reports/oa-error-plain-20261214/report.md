# OA-ERROR-PLAIN-20261214 · 历史错误原始代码外露且不可关闭

分支：`fix/one-agent-error-plain-20261214`
基线：`origin/beta` = `666b198`（clone 时 beta/main 均未移动，按 `ls-remote` 实读）
隔离目录：`/work/one-agent-error-plain-20261214-r3`（staged 凭据克隆，未使用共享 checkout）

## 0. Gate0

| 条件 | 实测 |
| --- | --- |
| `/work` 存在且可写 | ✅ `drwxr-xr-x root` + `-w` |
| `/work/gitcred-stage/.git-credentials` 存在 | ✅ 128B，`-r--------` |
| 磁盘可用 > 10G | ✅ 104G avail（overlay `/`） |

零写入前进，无 BLOCKED。

## 1. 现场问题（线上 17:33 实测症状）

历史消息里的旧错误是**持久化在会话 JSONL 里的助手文本**：
`生成失败：credential resolution failed: VAULT_LOCKED`。`OA-ERROR-TOAST-V2` 只把
**实时 toast** 映射成人话，历史条目仍走普通正文渲染 → 原始英文一直外露，且没有任何
关闭/忽略入口。金库逻辑本轮未改，不索要、不填写任何 key/口令。

## 2. 改动（3 个文件 + 测试/证据）

| 文件 | 内容 |
| --- | --- |
| `src/app/error-plain.ts`（新） | 纯函数：`resolveStoredFailure()` 拆 `生成失败：…` / `模型请求失败（reason）：…` 信封 → 一句人话 + 原始详情；`withDismissedFailure` / `loadDismissedFailures` / `saveDismissedFailures`（`oa-error-dismissed-v1`，去重、上限 200、脏数据降级为空）。 |
| `src/ui/TranscriptError.tsx`（新） | 转写里的错误行：`人话 + 详情 + ✕`。原始代码只在**折叠的详情**里，默认不外露。 |
| `src/app/wave3-app.tsx` | 历史/新错误统一走 `resolveStoredFailure` 渲染；已忽略的 entry id 直接不渲染（跨刷新）；CSS 用 flex-wrap，窄屏自然换行。 |
| `public/index.html` + `public/assets/wave3-app-DFbwiDKS.js` 等 | `scripts/build-wave3-release.sh` 产出的可部署 bundle 与入口切换（部署脚本不构建，资产须入仓，与既有发布一致）。 |

映射规则（保持"简洁、不加说明文字"）：

* 已知机器码（`VAULT_LOCKED` 等）→ 复用 beta 已验证文案「金库未解锁，消息没有发出去。」等，
  原始串只进详情（`data-code` 仍保留机器码，供测试/取证）。
* 未知技术英文（`upstream exploded…`、`provider stopped: …`）→「生成失败，请重试。」+ 详情。
* 已是人话（含中日韩字符）→ 原样显示，不出现多余的「详情」按钮。
* 非失败正文 → 仍走原渲染（代码卡等不受影响）。

## 3. 回测

| 项 | 命令 | 结果 |
| --- | --- | --- |
| typecheck | `npm run typecheck:app` | ✅ 0 error |
| build | `npm run build:wave3`（发布用 `scripts/build-wave3-release.sh`） | ✅ 58s / 68s，入口 `wave3-app-DFbwiDKS.js`，sha256 `13eb9da4…b51b9c` |
| 新增单测 | `./tests/run_oa_error_plain_20261214.sh` | ✅ 7/7 |
| 邻接回归 | `./tests/run_oa_error_toast_v2_20261214.sh` | ✅ 2 pass / 1 skipped（beta 既有 skip 未改） |
| 邻接回归 | `./tests/run_oa_vault_flow_ux_20261214.sh` | ✅ 4/4 |

单测覆盖：`VAULT_LOCKED` / 未知技术错误 / 已是人话 / 非失败正文 / 关闭幂等+上限+脏存储；
DOM 用 `SessionManager.appendMessage` 写入**旧客户端形态**的原始错误条目，断言默认不含
`VAULT_LOCKED|credential resolution failed|upstream exploded`、`详情` 展开后才有原始串、
✕ 只移除该条且 id 落 `localStorage`、卸载重挂载（等价刷新）后不再出现。

## 4. 真机浏览器（Chromium 1.66 / 本地构建 bundle）

脚本：`reports/oa-error-plain-20261214/browser-verify.mjs`（静态服务 `serve.mjs`，本机 8911 端口，
用真实 `public/` 构建产物，`localStorage` 里种入旧客户端代码形状的会话 JSONL：两条历史错误，
分别是 `VAULT_LOCKED` 与 `upstream exploded`）。**没有任何网络/金库/密钥参与**。

结果：**21/21 通过**（原始 JSON：`evidence/browser-result.json`）

桌面 1440×900（截图 `evidence/desktop-1440-*.png`）：

* 2 条历史错误 → 2 个错误行；`data-code` = `VAULT_LOCKED` / `UNKNOWN`
* 可见文案：「金库未解锁，消息没有发出去。」/「生成失败，请重试。」
* `message-list` 文本中 `/VAULT_LOCKED|credential resolution failed|upstream exploded|mock provider/` = **false**
* 详情默认折叠；点击「详情」才出现 `credential resolution failed: VAULT_LOCKED`，再点收合
* ✕（`aria-label="忽略这条错误"`）只移除该条；`oa-error-dismissed-v1` = `["<id>-a1"]`
* 刷新后仍是 1 条（不重复弹出）；页面无横向溢出

窄屏 540×812（截图 `evidence/narrow-540-*.png`）：

* 同样只显人话、无原始串；卡片 `x=16 w=508`（540 视口内），✕ `x=491 w=22` 完整可点
* 展开详情后卡片 `h=85`，仍在视口内、`scrollWidth=540` 无横向滚动
* 关闭 → 1 条；刷新后仍 1 条

**说明**：本次没有构造新的线上历史错误（线上 demo 无 `VAULT_LOCKED` 旧记录可造，且本轮不碰金库）。
因此历史场景证据 = 真实浏览器中种入旧格式 JSONL 后渲染真实构建产物 + 单元/DOM 测试；
不涉及对线上数据的写入。

## 5. 边界

* 未改金库/凭据解析逻辑；未索要、未写入任何 key 或口令。
* 只推 `fix/one-agent-error-plain-20261214`，不合入 beta/main，不删任何分支。
* 关闭状态按浏览器本地记录（`oa-error-dismissed-v1`），换浏览器/清存储会重新显示该历史错误
  （内容仍是人话，原始串仍在折叠详情里）。

## 6. 分支 head

head 以远端实读为准（本报告所在分支的最后一次提交；报告本身可能在代码提交之后多一个 docs 提交）：

```
$ git ls-remote origin refs/heads/fix/one-agent-error-plain-20261214 refs/heads/beta refs/heads/main
<branch head>  refs/heads/fix/one-agent-error-plain-20261214
666b198c2d2197ab50b5240587656652a3708f05  refs/heads/beta
666b198c2d2197ab50b5240587656652a3708f05  refs/heads/main
```

代码、测试、证据与本报告在同一个提交里（单提交分支）。beta/main 仍为基线 `666b198`，未合入、未删除任何分支。

OA-ERROR-PLAIN-20261214-DONE

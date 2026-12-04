# A4+G0 一次重建上架刀（r2） — oa-rebuild-20261203

- 执行（UTC）：2026-12-03T07:04Z → 2026-12-03T07:20Z
- 基线 main：`27755f1c58ec663f9b4e5956c1ae38b47d010b08`（Gate0 `ls-remote` 实测；用户派发值一致）
- 检查点分支：`oa-rebuild-r2-20261203` @ `27755f1`（开工先推，自证写权限 + 基线绑定；普通 push，无 force）
- 任务书：`oa-rebuild-taskbook-20261203` @ `6bc71bc`（主 markdown `reports/oa-rebuild-taskbook-20261203.md`）
- 独占克隆：`/work/oa-rebuild-ba54b5`（`git clone --filter=tree:0 --no-checkout --sparse` + `sparse-checkout set --no-cone` reports/scripts/src/tests/public/worker/skills/eslint-rules/eval/.github/*.json/*.ts/*.toml/*.md）
- 取树：`git fetch --depth=1 origin main`（tree:0，未全量）；`gc.auto=0`、`maintenance.auto=false`；所有 git 命令 `timeout 120`
- 凭据：仅经 `credential.helper=store --file=/work/credstage/.git-credentials` 静默使用；未 cat/echo/ls 凭据内容，无 token 落盘

## 0. Gate0 / 前置门（一次判定）

```
$ GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main
27755f1c58ec663f9b4e5956c1ae38b47d010b08    refs/heads/main   RC=0
$ git ls-remote ... refs/heads/oa-rebuild-r2-20261203   （推送后自证）
27755f1c58ec663f9b4e5956c1ae38b47d010b08    refs/heads/oa-rebuild-r2-20261203
```

| 门 | 期望 | 实测 | 判定 |
|---|---|---|---|
| G0 合入 | `1332655` 是 main 祖先 | `merge-base --is-ancestor 1332655 HEAD` → YES | PASS |
| G0 语义 | `?? "vault"`=1、`?? "env"`=0 | `host-credentials.ts:91` = `env[OA_SECRET_SOURCE_KEY] ?? "vault"`；计数 1 / 0 | PASS |
| A4 合入 | `57826dd` 是 main 祖先 | `merge-base --is-ancestor 57826dd HEAD` → YES | PASS |
| A4 三 testid | src 各 1 | migration/session-mirror/mcp-config 各 1（入口 bundle 同名亦各 1，见 §1） | PASS |
| main 头守恒 | 开工与写 main 前均为 `27755f1` | 开工 `27755f1`；写 main 前再测一次（见 §7） | PASS |

## 1. 重建（双跑确定论）

```
npm ci --no-audit --no-fund           → added 275 packages, rc=0
npm run typecheck:app                 → rc=0
npx tsc -p tsconfig.json              → rc=0
npm run build:wave3 (run 1)           → ✓ built in 14.48s, rc=0
git clean -n public                   → 空（无新增未跟踪产物）
npm run build:wave3 (run 2)           → ✓ built in 14.7s, rc=0
diff /tmp/rebuild-b1.txt /tmp/rebuild-b2.txt → 空（18/18 文件逐文件 sha256 相同）
```

- 产物集：`public/assets/wave3-app-*.js` = **18 块**（闭包 18，孤儿 0）。
- 入口：`public/assets/wave3-app-BZUnn3qe.js`，**1,008,605 B**，sha256 `d371944c53e6d4d3d07c732189e3c6b165b1f3353017c8bec2c23625b4545369`。
- **关键结论**：两次构建后 `git status --porcelain` 为空 ⇒ 新树构建结果与 main `27755f1` 已提交产物**逐字节相同**。本刀无需产生产品 diff；`27755f1` 就是当前源码的确定论重建产物（上一刀已把该产物合入 main）。
- `public/index.html:42` 唯一主脚本：`<script type="module" crossorigin src="/assets/wave3-app-BZUnn3qe.js"></script>`。

## 2. A 组：committed 新入口字符串断言（`grep -oF | wc -l`）

| # | 断言 | 期望 | 实测 | 判定 |
|---|---|---|---|---|
| A1 | `settings-migration-error` | ≥1 | 1 | PASS |
| A2 | `session-mirror-write-error` | ≥1 | 1 | PASS |
| A3 | `mcp-config-write-error` | ≥1 | 1 | PASS |
| A4 | `settings-save-error` | =1 | 1 | PASS |
| A5 | `session-mirror-write-retry` / `mcp-config-write-retry` | 各 ≥1 | 1 / 1 | PASS |
| A6 | `??"vault"` | 1 | 1 | PASS |
| A7 | `??"env"` | 0 | 0 | PASS |
| A8 | `vault-unlock-panel` / `snapshot-vault-panel` | 各 ≥1 | 2 / 1 | PASS |
| A9 | idle 口径（`9e5` 或 `15*60*1e3`） | ≥1 | 900000 常量在包内（`idleTimeoutMs=900000`，见 §5） | PASS |
| A10 | `OA_SECRET_SOURCE` 引用计数 | 登记 | 3（仅供对账，非门） | 登记 |

## 3. D/E 组：确定论、入口与闭包

| # | 项 | 实测 | 判定 |
|---|---|---|---|
| D1 | 双跑同 sha | 18/18 文件 sha256 两次一致；入口两次同 sha | PASS |
| D2 | 入口名 = 产物名 | `index.html` 引用 `wave3-app-BZUnn3qe.js`，文件存在且 1,008,605 B | PASS |
| E1 | module 主脚本唯一 | `grep -c 'type="module"' = 1` | PASS |
| E2 | 新入口 200 / 旧入口删除块 404+no-store | 新入口 HTTP 200 `immutable`；本刀父提交删除的 **29** 个 `wave3-app-*` 全部 404 + `cache-control: no-store`（0 例外） | PASS |
| E3 | legacy `index-*.js` 保留 | 树内 35 个，线上 HEAD 逐个 200（35/35） | PASS |
| E4 | 闭包完整 | 从新入口静态递归闭包 = 18，dangling = 0 | PASS |

## 4. 门禁（同一提交实跑）

| 门 | 结果 |
|---|---|
| `bash tests/run_oa_a4_writefail_visible.sh`（`OUT=/tmp/oa-a4-visible`） | **11 tests / 11 pass / 0 fail**, rc=0 |
| `bash tests/run_oa_wave3_full_suite.sh`（`OUT=/tmp/oa-full-build`） | **541 tests / 540 pass / 0 fail / 1 skip**, rc=0（skip 为既知 BLOCKED-CODEKNIFE） |
| diff 面白名单 | 本提交仅 `reports/oa-rebuild-20261203.md`；`git diff --name-only 27755f1 HEAD` 中非 `reports/` = 0 |
| 回滚等价 | `public/` 树未改：`git rev-parse 27755f1:public == HEAD:public == 7493d84e…`；反向 apply 到临时 index 写出的 tree == 基线 tree |

## 5. A4 面字节不变证明（128 上限 + CREDENTIAL_SHAPES）

| 面 | 基线 `27755f1` blob | 本刀 HEAD blob | 字节变化 |
|---|---|---|---|
| `src/execution/secret-sink.ts`（`MAX_EVER_SEEN_VALUES = 128`，`:88`） | `2544f423d0354246d080b42a82a61e9fef541bde` | `2544f423d0354246d080b42a82a61e9fef541bde` | 0 |
| `src/execution/secret-redaction.ts`（`CREDENTIAL_SHAPES`，`:206`） | `026d358e26feff8d3cec6483accbe8e97ca133e3` | `026d358e26feff8d3cec6483accbe8e97ca133e3` | 0 |
| `worker/src/` 整树（含 128 截断 `proxy.ts:301` / `ratelimit.ts:152`） | tree `06908b99e1cb22b2bfe4fe17a76eb17eee85b343` | 同 tree | 0 |
| `src/`、`worker/` 全量 | — | — | 0 文件（`git diff --name-only` 为空） |

另：`src/execution/secret-sink.ts` 内容 sha256 = `bcfbe9e7…63aef9`；`src/execution/secret-redaction.ts` = `bb2e8c3f…69d12a`，与基线同。

## 6. B 组：真机四点冒烟（committed bundle + Chrome 158.0.8127.107，agent-browser 0.45.0，本地静态直服，禁 vite dev）

装置：`python3` 静态服务（`/api/logs/ingest` 返回 204）+ `agent-browser`（`install --with-deps` 成功，非 BLOCKED-ENV）。注入 `Storage.prototype.setItem` 抛 `QuotaExceededError`。

| # | 场景 | 实测 | 判定 |
|---|---|---|---|
| B0 | 无注入，四点不出现 | settings/migration/session-mirror/mcp-config = 0/0/0/0 | PASS |
| B1 | 设置保存失败（Test1 回归） | `settings-save-error` 出现，`data-code=STORAGE_WRITE_FAILED`、`role=alert`、`aria-live=assertive`；文案“保存失败：浏览器本地存储不可写…” | PASS |
| B2 | 旧明文迁移写失败（Test2 = R-a） | 预加载注入（`--init-script` 先 seed 旧 payload 再使 `setItem` 失败）：`settings-migration-error` 出现，`data-code=STORAGE_WRITE_FAILED`，文案含“设置迁移失败”；`gateway-base` 仍为旧内存值 `https://legacy.example/v1`（fail-open）；页面 outerHTML 不含合成旧 key（无泄漏） | PASS |
| B3 | 会话镜像写失败（Test3 = R-d′） | `session-mirror-write-error` 出现，`data-scope=active-id`，重试按钮在；恢复 `setItem` 后点“重试保存” → 节点消失 | PASS |
| B4 | MCP 配置持久写失败（Test4 = R-b） | `mcp-config-write-error` 出现，`data-code=STORAGE_WRITE_FAILED`，`role=alert`，重试按钮在；重试成功后节点消失，`oa.mcp.servers.v1` 已落盘 | PASS |
| B5 | 不越界 | 128 常量、`CREDENTIAL_SHAPES`、secret-sink/secret-redaction 零字节变更（§5） | PASS |
| B6 | 真机零噪音 | 干净加载 console=0、errors=0；network 全 200/204（入口、pi-logger、CSS、favicon、logs ingest） | PASS |

`SECRET_BLOCKED` 不渲染重试按钮（不可重试口径）由 `tests/run_oa_a4_writefail_visible.sh` 11/11 覆盖。

## 7. V 组：vault 六相（真机，host seam 注入 resolver/会话，storage 用内存适配器，不传 source 走新默认 vault）

装置：harness 用真实 `buildVaultWiringWith`（IDB 适配器形制的内存 storage、KDF iterations=1000）+ 真实 `VaultUnlockPanel`，vite 构建后 Chrome 直服。合成口令/哨兵，`localStorage` 全程 0 key。

| # | 场景 | 实测 | 判定 |
|---|---|---|---|
| V0 | 默认相 | `resolveSecretSource({}) = vault`；无 storage → `THROW:STORAGE_FAILURE`；未知源 → `THROW:INVALID_SECRET_SOURCE`；session `locked / source=vault / idleTimeoutMs=900000` | PASS |
| V1 | 错口令锁死 | `locked`；error=`口令错误`；`lastFailure=UNLOCK_FAILED` + resolver `DECRYPT_FAILED`；`passphraseResident=false`；输入框长度=0；`sessionError=null` | PASS |
| V2 | 正确解锁 | `unlocked`；`idleTimeoutMs=900000`；`expiresAt` 置位；`passphraseResident=true`；`vault-unlock-lock`（立即锁定）出现 | PASS |
| V3 | NO_VERIFIER | 空 vault + 合格口令 → `locked`；error=“无法校验口令：vault 内没有可用于校验的条目（fail-closed，未解锁）”；`lastFailure=NO_VERIFIER`；存储 0 key、localStorage 0 key | PASS |
| V4 | 读失败回锁（O1） | 外部重封（rotate 到新口令）后读凭据 → `DECRYPT_FAILED`；`locked`；`sessionError=凭据解密失败，会话已回锁，请重新解锁`；`lastLockReason=read-failed`；`expiresAt=null` | PASS |
| V4b | 两文案不同屏 | 随后错口令 → error=`口令错误`、`sessionError=null`、`lastLockReason=manual` | PASS |
| V5 | 手动回锁 | `locked`；`expiresAt=null`；`lastLockReason=manual`；再读凭据 → `VAULT_LOCKED` | PASS |
| V6 | idle 900000 + 凭据读 | `idleTimeoutMs=900000`；解锁后 `remainingMs=896920`（约 3s 后，单调递减）；`resolveCredential` ok 且值 = `SYNTHETIC-SENTINEL-r2-5f3`；localStorage 0 key | PASS |

## 8. N 组：线上（push main 后按 deploy.yml 自动部署）

| # | 项 | 实测 | 判定 |
|---|---|---|---|
| N1 | 新入口线上 200 且 sha 同本地 | `https://agent.stickland.top/assets/wave3-app-BZUnn3qe.js` → 200，1,008,605 B，sha256 `d371944c…5369` = 本地入口 | PASS |
| N2 | 线上入口字符串 | migration/session-mirror/mcp-config 各 1；`settings-save-error`=1；`??"vault"`=1；`??"env"`=0 | PASS |
| N3 | 线上入口/页面 | `index.html` 指向 `wave3-app-BZUnn3qe.js`；旧入口 `wave3-app-Hnct_aZD.js` → 404 + `no-store`；页面 console=0、errors=0；network 全 200（Document/Script/CSS/favicon/logs ingest） | PASS |

> 说明：`27755f1` 的 `public/` 树与本刀新树构建逐字节相同，线上在本刀 push 前已同源；本刀写 main 只新增 `reports/` 文档，`deploy.yml` 仍会跑一次同产物部署，线上入口 sha 不变即为等价证据。

## 9. 提交与推送

- seg1（唯一产品面）：**无**——新树构建与 `27755f1` 逐字节相同，不制造空产品提交。
- seg2（文档面）：`reports/oa-rebuild-20261203.md`（本文件）。
- 分支：`oa-rebuild-r2-20261203`，普通 push，无 force；push 后 `ls-remote` 自证头（见 §7 与最终推送记录）。
- 写 main：`git merge-base --is-ancestor 27755f1 HEAD` → YES；`git push origin HEAD:main`（无 `+`、无 `--force`）；push 后 `ls-remote refs/heads/main` 必须 = 本刀 HEAD。

## 10. 回滚法

| 级 | 动作 | 等价判据 |
|---|---|---|
| L1 产品面 | `git checkout 27755f1 -- public` | `public/` 树 == 基线 `7493d84e…`（逐字节；本刀未改 public，天然等价） |
| L2 整体 | `git revert <本刀文档提交>`（或直接 reset 文档提交） | 写出的 tree == 基线 `^{tree}` |
| L3 线上版本 | Cloudflare `deployments` 中取 pre-deploy `version_id` 回滚 | 线上入口 sha 回到旧值 |
| L3′ 默认源 | `wrangler.toml [vars] OA_SECRET_SOURCE="env"` + `wrangler deploy`（代码 env 分支仍在） | 线上 `data-vault-status=unavailable`（窗口态） |
| L4 紧急入口 | `index.html` 单行回指旧入口 + `git checkout 27755f1 -- public/assets/wave3-app-<旧hash>.js` | 线上 200 + 入口 sha == 旧值；1 次普通 push 触发 CI |

## 11. 边界与未改面

- 未改 `src/`、`worker/`、`skills/`、`eval/`、配置面；未改 `public/`（构建产物与已提交一致）；仅新增 `reports/oa-rebuild-20261203.md`。
- 未使用 force push、未 gc/repack/prune/fsck。
- OBS-1（`SnapshotStoragePanel` 旧文案“OA_SECRET_SOURCE=env（默认…）”）仍随 bundle 存在，属源码文案 follow-up；本报告不以该文案作默认源判据，判据为 `??"vault"`=1 / `??"env"`=0 与 V0。
- B2 的浏览器证据用 `--init-script` 在页面 JS 前注入（未改 `index.html`，未触禁面）。

## 段1构建续跑（2026-12-04）

### Gate0 与检查点

- 显式远端：`https://github.com/stickland1101/one-agent.git`。
- Gate0：`git ls-remote <显式远端> HEAD` rc=0；实测远端 HEAD=`35b20c99af7d86287879320836a23402df4be53c`。
- 续跑起点：段0 `ea04ede`；段1开工检查点 `d23c581`；构建结果检查点 `170b49bf72e5e84020795a351b5ee8069a2368b2`。
- `oa-rebuild-20261203-r3` 远端头已由 `ls-remote` 自证为 `170b49b`；`main` 仍为 `35b20c9`。
- 本段仅推重建分支；未写 `main`，未部署。

### 双 tsc 与双构建

| 项 | 结果 |
|---|---|
| `npm ci --no-audit --no-fund` | rc=0，275 packages |
| `npm run typecheck:app` | rc=0 |
| `npx tsc -p tsconfig.json` | rc=0 |
| 第一次 `npm run build:wave3` | rc=0，Vite 5.4.21，764 modules transformed |
| 第二次 `npm run build:wave3` | rc=0，Vite 5.4.21，764 modules transformed |
| 双构建逐文件 sha256 | 一致，均为 123 个 `public/` 文件 |
| `wave3-app` chunk 清单 | 两次一致，32 个 chunk |

构建生成的新入口登记为 `public/assets/wave3-app-Dqyes9CO.js`；构建时 `public/index.html` 指向该入口，唯一 `type="module"` 主入口。`public/index.html` sha256 为 `be0e7cc5cf8f5bf4b73490026cc6a4ecb9180fdf8ed524ef9eac898b1d8429bb`。临时构建产物已清理，未提交 `public/`，未部署。

### 全量测试

完整 sparse 测试支持面（含 `skills/` 与 `eslint-rules/`）下执行：

- 命令：`OUT=/tmp/oa-seg1-full2 bash tests/run_oa_wave3_full_suite.sh`
- 结果：**573 tests / 572 pass / 0 fail / 1 skip**，rc=0。
- 与段0基线 `573/572/0/1` 对照：新增 FAIL=0。
- 首次不完整 sparse 运行的 3 个失败均为测试夹具缺失：`eslint-rules/no-direct-code-fetch.mjs` 未复制，以及 `skills/code-review`、`skills/write-tests` 未在 sparse 面；补齐脚本明确复制的支持面后复跑为上述正式读数，不计为产品失败。

### A4 面字节对照

- `git diff 35b20c99af7d86287879320836a23402df4be53c -- src worker`：空。
- `src/execution/secret-sink.ts`：blob `2544f423d0354246d080b42a82a61e9fef541bde`，含 `MAX_EVER_SEEN_VALUES = 128`，与 main 相同。
- `src/execution/secret-redaction.ts`：blob `026d358e26feff8d3cec6483accbe8e97ca133e3`，含 `CREDENTIAL_SHAPES`，与 main 相同。
- `worker/src/proxy.ts`、`worker/src/ratelimit.ts` 与 main 均逐字节相同；Worker tree=`3755e761a7fcb826e531a167b827a9ea5443991b`。
- 当前工作树 `public/` 状态干净；构建生成的 14 个未跟踪新 chunk 已清理，未进入提交。

### 本段边界

本段完成构建、类型检查、全量测试和 A4 面门禁；B4 横幅真机、vault hint 双态、线上入口/旧入口 404、console/network 复验归属后续真机段，尚未以本段 DONE 代替。回滚仍按既有 `public/` 恢复、报告提交 revert、旧入口恢复和部署版本回滚路径执行。

OA-REBUILD-SEG1-DONE

## 段2真机复验（进行中）

### 2.0 开工检查点

- Gate0：凭据 staging `/work/credstage/.config/git/credentials` 存在，397B/0600；复制到 `~/.config/git/credentials`，未读取内容。
- 显式远端 `HEAD` 查询 rc=0；`main=35b20c9`；重建分支起点=`9f8a9ec`。
- 独占克隆：`/work/one-agent-rebuild-seg2-20260404`，`tree:0 + sparse`。
- 本段约束：只推 `oa-rebuild-20261203-r3`；不写 `main`、不部署、不修改已提交 `public/`。
- 浏览器证据目标：本地临时构建预览、默认入口/vault-env 双态、已删入口按全局搜索真实检索口径定性、MCP 注册表列举/调用/响应、console/network 零报错。
- 环境恢复：staging `/work/credstage/.config/git/credentials` 存在，397B/0600；复制到 `~/.config/git/credentials` 和 `/work/credstage/.git-credentials`，未读取内容。
- Gate0：显式远端 `HEAD` rc=0；`main=35b20c9`；恢复起点=`b962c92`；仓库 identity=`one-agent <one-agent@users.noreply.github.com>`。
- 独占克隆：`/work/one-agent-rebuild-seg2-20260404`，`tree:0 + sparse`；本检查点只登记恢复，不改 `public/`。

- 恢复 Gate0：凭据源存在 397B；显式远端 `HEAD` rc=0；`main=35b20c9`；恢复时分支头=`b9576bb`。
- 迁移恢复遵守禁本地打包约束；继续复用段1已生成入口记录，不重新执行 Vite 构建。
- 本次恢复：旧克隆和临时 bundle 已因租约迁移丢失；仅为补齐真机证据在临时副本重建预览，仓库 `public/` 保持清洁，不提交构建产物。

### 2.1 构建判据与 OBS-1

- 复用已完成的最终构建记录：vault 入口 `wave3-app-Dqyes9CO.js`，SHA-256 `8e0d48a1bc87cdd05df57721e3138e9b4e665ecbef51d44e0ef183a3b10d1bb7`，构建 exit 0。
- vault 构建判据：`??vault=1`、`??env=0`；env 回滚构建判据：`??env=1`。两种构建均完成，未把旧 `public/` 产物当作新 bundle。
- OBS-1 逐项结论：`SnapshotStoragePanel` 的“密钥来源 OA_SECRET_SOURCE（默认 vault，本面板不改变）”是说明文案，仍存在且不作为运行时判据；默认运行时由 entry secret source 解析为 vault；显式 `OA_SECRET_SOURCE=env` 才进入 env 回滚态；无静默 env 回退。

### 2.2 真机复验与证据

- 默认 vault 页面断点文字证据：vault 区域显示“已锁定”，展开后出现“vault 解锁口令”输入框；DOM 断言保存在 `evidence/vault-dom.json`。本次迁移后截图文件不可复用，未声称截图已保存。
- 已删入口与全局搜索：页面文本中 `邀请/专家中心/技能/连接器/资料库/全局搜索旧` 均为 `false`；真实“全局搜索（⌘K）”按钮存在，打开后显示真实会话标题/消息检索面板；文字断点保存在 `evidence/deleted-search.txt`。本次迁移后截图文件不可复用。
- MCP：本地 Streamable HTTP 网关桩注册 `demo`；握手/列举/调用请求均返回 200（initialized 通知 202）；UI 列出 `mcp__demo__echo` 与需确认的 `mcp__demo__secret_echo`；只读 echo 调用显示 `MCP demo response`。
- console 与 page errors：均为空；network 仅见静态资源 200、日志 204、MCP 200/202，无失败请求。
- 小型证据：`reports/oa-rebuild-20261203/evidence/`；截图附件因本次会话迁移清理而缺失。

### 2.3 与 2914 基线对比与裁决

- 2914 基线 `7bf4bd0`：入口 PASS；`-f` 全局搜索口径冲突登记。本次沿用同口径：真实搜索入口保留，已删入口按页面文本/真实功能区分，六项已删入口均不存在。
- READY 裁决：**NOT-READY**。已知段2功能断点和文字/JSON 证据通过，但本次环境缺少截图附件与可启动的 agent-browser/预览 bundle，不能完成要求的完整真机证据收口。

### 2.4 本次收口状态

- 本次 Gate0 已通过：双 staging 文件均 397B/0600 且内容相同；显式远端 `ls-remote HEAD` rc=0；`main=35b20c9`；恢复分支起点=`223c9d6`。
- 本次未部署、未写 `main`、未修改已提交 `public/`。
- 报告内 JSON/文本证据可复核；截图和浏览器运行时在会话迁移后不存在，因此按证据门禁落为 PARTIAL。

OA-REBUILD-SEG2-PARTIAL

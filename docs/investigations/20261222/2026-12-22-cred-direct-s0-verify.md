---
kind: investigation
title: cred-direct S0 verify (plan/rulesets, five-repo protection, R2, bundle vs shallow, App permissions)
status: active
created: 2026-12-22
updated: 2026-12-22
owners: [bridge]
tags: [evidence, cred-direct]
---

# cred-direct S0 核实（只读）

- Lane: `fix/cred-direct-s0-verify-20261222`
- Marker: `CRED-DIRECT-S0-VERIFY-DONE`
- Repo: `bridge`
- Date: 2026-12-22
- Isolated workspace: `/work/bridge-creddirect-s0`（full、non-shallow、single-branch `main` 的独立 clone；会话 scratch `/tmp/creddirect-s0-probe`）
- 结论语义：`PASS` = 本 lane 实测通过；`MEASURED` = 只有数值，不代表策略结论；`UNKNOWN` = 本 lane 无访问/无证据，**不冒充 PASS**。

## 结论摘要

| 项 | 结论 | 证据句柄 |
| --- | --- | --- |
| Gate0 | **PASS** | §1：`/work/bridge` 是 git 仓、remote 经 insteadOf 指向 broker、`/` 可用 103G |
| 账号套餐 / rulesets 可用性 | **UNKNOWN** | §2：本 lane 无 GitHub API 凭据（`gh` 未登录；broker token 是 git-only `cbt_`）；仅给出主会话可复制的 `gh api`/浏览器检查清单 |
| 五仓保护现状 | **UNKNOWN** | §3：`bridge` 经 broker 可达（rc=0），其余四仓 broker 403；保护/ruleset 需要 Administration read，本 lane 与 App 上限都不具备 |
| R2 开通状态 | **UNKNOWN** | §4：无 R2/Cloudflare/S3 凭据名、无 wrangler 登录态、五仓无 R2 binding 配置；并注明 R2 语义有二义性 |
| 五仓 bundle vs 浅克隆字节 | **MEASURED** | §5：五仓均有精确字节数；one-agent 的 HEAD bundle 38.37 MiB 超过 bundle plane 默认 32 MiB |
| App 权限清单 + 浏览器步骤 | **DELIVERED（未执行创建）** | §6：权限上限 `metadata:read + contents:write`，逐项步骤与验证命令 |
| 登记面 | **declared** | §7：本 lane 只新增本调研文档，无 schema/env/registry/deploy 改动 |

## 1. Gate0（正面条件，实测）

```console
$ hostname
85f8c0c22a7e
$ git -C /work/bridge rev-parse --is-inside-work-tree
true
$ git -C /work/bridge remote -v
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git (fetch)
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git (push)
$ git -C /work/bridge config --get-regexp 'url\..*\.insteadOf'
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
$ df -h / | tail -1
overlay  108G  4.9G  103G  5% /
$ curl -sS -o /dev/null -w '%{http_code}\n' https://code.stickland.top/v1/cred/healthz
200
```

说明：`85f8c0c22a7e` 是 12 位 hex 主机名，**不能单独证明沙箱**；上面的仓/remote/insteadOf/磁盘/broker 健康检查才是 Gate0 正面证据。隔离 clone：

```console
$ git clone --single-branch --branch main \
    https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git \
    /work/bridge-creddirect-s0
$ git -C /work/bridge-creddirect-s0 rev-parse --is-shallow-repository
false
$ git -C /work/bridge-creddirect-s0 log -1 --oneline
5460d015 Merge pull request #63 from stickland1101/beta
```

未使用共享 checkout 做修改；所有写操作只在 `/work/bridge-creddirect-s0` 与本会话 `/tmp/creddirect-s0-probe`。

## 2. 账号套餐 / rulesets 可用性：UNKNOWN

**本 lane 不可得的原因（实测）**

```console
$ gh auth status
You are not logged into any GitHub hosts. To log in, run: gh auth login
$ env | grep -iE '^(GH_|GITHUB_)' | sed 's/=.*/=<redacted>/'
(empty)
```

- `BRIDGE_CRED_TOKEN` 是 `cbt_` git capability；broker 的 API 面按设计拒绝 git capability（`docs/cred-broker-stage3-20261214.md` 的 cross-plane isolation）。因此本 lane **不能**调用 GitHub API。
- 禁止匿名直连 `github.com`；本 lane 未尝试。
- 私有仓的 rulesets 需要账号套餐为 **Pro/Team**（任务前提）。免费账号即使有 ruleset UI，私有仓也不可用；这必须在主会话用有权限的账号核实，不能从 git refs 推断。

**主会话可复制检查**

```bash
# 账户套餐（个人）
gh api user --jq '.plan.name'                  # 可能为空，浏览器为准
# 组织套餐（若是组织仓）
gh api orgs/<org> --jq '.plan.name'

# rulesets 与生效规则
for r in bridge colab-lab newapi one-agent okx; do
  echo "== $r"
  gh api "repos/stickland1101/$r/rulesets" --jq '.[] | {id,name,target,enforcement}'
  gh api "repos/stickland1101/$r/rules/branches/main" --jq '.[] | {type,ruleset_id}'
done
```

浏览器：用户套餐 `https://github.com/settings/billing`；组织套餐 `https://github.com/organizations/<org>/settings/billing`；仓 rulesets `https://github.com/stickland1101/<repo>/settings/rules`。判据：私有仓能看到并启用 Rulesets，且 plan 显示 Pro/Team 或更高。

**UNKNOWN 的部分**：套餐名、rulesets 数量/是否启用、是否有 bypass。下一步由主会话带 admin token 或浏览器完成。

## 3. 五仓保护现状：UNKNOWN

**访问矩阵（本 lane 实测，broker URL，不打印凭据）**

| 仓 | `git ls-remote <broker-url> HEAD` | 说明 |
| --- | --- | --- |
| bridge | rc=0，`5460d01597a45ef05fc1549963508db2740d33d9` | 当前 lane capability 可用 |
| colab-lab | rc=128，HTTP 403 | broker `repo-not-allowed`（capability 只覆盖 bridge） |
| newapi | rc=128，HTTP 403 | 同上 |
| one-agent | rc=128，HTTP 403 | 同上 |
| okx | rc=128，HTTP 403 | 同上 |

403 是**本 lane 的 capability 范围**，不是仓库保护、不是仓库不存在。五仓在本地都有 depth=1 的浅克隆，可离线测量（§5）：

| 仓 | 本地 HEAD（浅克隆） | 上游头 |
| --- | --- | --- |
| bridge | `5460d01597a45ef05fc1549963508db2740d33d9` | 已 ls-remote 自核相同 |
| colab-lab | `971bb4df3c6f56e7a94dc4c64be9770c28d176b0` | UNKNOWN（403） |
| newapi | `c0b357adda8d753c804e88b477c53ddf0a729356` | UNKNOWN（403） |
| one-agent | `0fda30a1cb7b9006dc293ed9d6f2a6477e92c9b7` | UNKNOWN（403） |
| okx | `8a001674b4ea83a467041ecf115772507ded1592` | UNKNOWN（403） |

**保护状态为何 UNKNOWN**：branch protection/rulesets 只能经 GitHub API 读取，且通常需要 admin 权限（或 App 的 Administration: read）。本 lane 无 API 凭据；§6 的 App 权限上限又刻意不含 Administration。因此保护现状必须由主会话用人类 admin token 或浏览器核实：

```bash
for r in bridge colab-lab newapi one-agent okx; do
  for b in main beta; do
    echo "== $r/$b"
    gh api "repos/stickland1101/$r/branches/$b/protection" 2>&1 | head -c 400; echo
  done
done
```

浏览器：`https://github.com/stickland1101/<repo>/settings/branches` 与 `.../settings/rules`。判据：是否要求 PR/review、是否 linear history、是否禁止 force/删除、谁在 bypass 列表。

## 4. R2 开通状态：UNKNOWN

**语义有二义性，先请主会话确认是哪一个：**

1. **Cloudflare R2**（对象存储，bundle/备份常用）：本 lane 无法查。
2. **恢复层级 R2**（host 死亡/迁移）：`docs/session-lifecycle-design.md:381` 明确 R2 不在范围内。
3. **autodeploy 演练 R2**（第二轮）：见 `docs/autodeploy-drill-r2-20261222.md`。

**本 lane 对 Cloudflare R2 的实测证据（只按名字检查，不打印值）**

```console
$ env | grep -iE '^(R2_|CLOUDFLARE_|AWS_)' | sed 's/=.*/=<redacted>/'
(empty)
$ command -v wrangler
(no output)
$ rg -n -i 'r2|cloudflare' deploy/ --glob '!docs/**'
# 只有文档/注释与无关的 sha256:r2 测试夹具；无 R2 bucket/binding 配置
```

`~/.config/.wrangler` 只有另一个 lane 的本地 wrangler 日志与 metrics，无登录态/凭据。五仓工作树中也没有 R2 binding（只看到 one-agent DESIGN 的未来归档设想、okx 文档里的 Cloudflare 网站校验等无关内容）。

**主会话检查**：`wrangler whoami`；`wrangler r2 bucket list`（需带 R2 读权限的 `CLOUDFLARE_API_TOKEN`）；或 `https://dash.cloudflare.com/` → R2。若 R2 指第 2/3 种语义，请直接引用对应文档并在任务书中明确。

## 5. 五仓 bundle 大小 vs 浅克隆字节（实测）

方法：五仓的 `/work/<repo>` 都是 depth=1 浅克隆（`git rev-parse --is-shallow-repository` = `true`，存在 `.git/shallow`）。浅克隆字节取**对象 pack 精确字节**；bundle 用该浅克隆可用的 HEAD 历史生成（无 prerequisite，`git bundle verify` 通过），输出到会话 `/tmp`：

```bash
for r in bridge colab-lab newapi one-agent okx; do
  git -C /work/$r bundle create /tmp/creddirect-s0-probe/bundles/$r-head.bundle HEAD
  git bundle verify /tmp/creddirect-s0-probe/bundles/$r-head.bundle
  stat -c '%n %s' /tmp/creddirect-s0-probe/bundles/$r-head.bundle
  du -sb /work/$r/.git/objects/pack
done
```

| 仓 | 浅克隆 pack（B / KiB） | `.git` 足迹（B） | HEAD bundle（B） | bundle MiB | pack MiB | bundle − pack |
| --- | --- | --- | --- | --- | --- | --- |
| bridge | 13,383,884 / 13,059 | 13,689,399 | 13,293,959 | 12.68 | 12.76 | −89,925 |
| colab-lab | 3,642,358 / 3,554 | 3,741,656 | 3,618,385 | 3.45 | 3.47 | −23,973 |
| newapi | 4,162,043 / 4,060 | 4,297,679 | 4,126,006 | 3.94 | 3.97 | −36,037 |
| one-agent | 53,330,160 / 52,057 | 54,258,712 | 40,232,885 | **38.37** | **50.86** | −13,097,275 |
| okx | 221,449 / 215 | 264,335 | 217,924 | 0.21 | 0.21 | −3,525 |

（1 MiB = 1,048,576 B。`.git` 足迹是测量时点值；共享 checkout 可能被其它 lane 变动，pack 字节是稳定主值。）

**解读与边界**

- bundle 与浅克隆 pack 在 bridge/colab-lab/newapi/okx 上几乎同量级（差 <1%）；one-agent 的 bundle 明显小于其浅克隆 pack（只含 HEAD 可达对象，浅克隆还含额外边界/杂散对象，`count-objects -v` 显示 86 个 loose）。
- bundle plane 的默认上限是 **32 MiB**，硬上限 **256 MiB**（`docs/cred-broker-stage5-20261214.md:30`）。按本表，**one-agent 的 HEAD bundle 38.37 MiB 与浅克隆 50.86 MiB 都超过默认 32 MiB**；其余四仓都低于 32 MiB。
- 这是 **HEAD-only bundle**（depth=1 可见历史）；不是上游完整历史。完整历史 bundle 需要 unshallow/全量 fetch，本 lane 按任务禁令**未做**（禁 `--no-filter`/`--unshallow`/`--find-object`），因此**全历史 bundle 大小 = UNKNOWN**。若 R2 里已有五仓 bundle，其大小同样 UNKNOWN（§4）。
- 结论只到字节事实：是否把 one-agent 的 `bundle_max_bytes` 提高、改用浅克隆、还是 partial clone，需要主会话决策。

## 6. GitHub App 创建：权限清单（上限 `metadata:read + contents:write`）与浏览器步骤

### 6.1 权限（Repository permissions）

| 权限 | 取值 | 理由 |
| --- | --- | --- |
| Metadata | **Read-only** | GitHub 强制包含；只读仓基本信息 |
| Contents | **Read and write** | clone/fetch 与 push 分支所需 |
| 其余全部 | **No access** | 上限要求；尤其 Administration、Workflows、Pull requests、Issues、Actions、Checks、Webhooks、Projects 都不授予 |

Account permissions 全部 No access。**上限的边界**：

- 读取 branch protection/rulesets 通常需要 **Administration: read**，不在上限内 → 保护现状由主会话的人类 admin token/浏览器核实（§3），不要为审计扩大 App。
- push `.github/workflows/*` 需要 **Workflows: write**，不在上限内 → cred-direct 的 App 不能改 workflow 文件；此类改动继续走 broker 或人工。
- Webhook：创建 App 时取消勾选 Active，避免引入 Webhooks 权限与回调面。

### 6.2 浏览器步骤清单（供主会话执行；本 lane 未执行）

1. 用拥有五仓的账号（个人 owner 或组织 owner）登录 GitHub。
2. 查套餐：`https://github.com/settings/billing`（或组织 billing）；确认 Pro/Team 或更高，否则私有仓 rulesets 不可用。
3. 打开 `https://github.com/settings/apps/new`（个人）或 `https://github.com/organizations/<org>/settings/apps/new`（组织）。
4. 填 App name、description、homepage（任意 HTTPS）；**Webhook 取消 Active**，不填 URL。
5. Repository permissions：Metadata = Read-only；Contents = Read and write；其它保持 No access（见 6.1）。
6. “Where can this GitHub App be installed?” 选 **Only on this account**。
7. Create GitHub App；记下 **App ID**（非机密）。在页面底部 **Generate a private key**：`.pem` 只下载一次，放控制面 `0600`，**不得**入 lane/日志/报告/仓库。
8. App 页面 → **Install App** → 选择账号 → **Only select repositories** 勾选 `bridge`、`colab-lab`、`newapi`、`one-agent`、`okx`。从安装 URL 记下 **installation ID**。
9. 铸造 installation token（控制面执行；私钥不出控制面）：
   - 用 RS256 签 JWT：`iss=<App ID>`，`iat=now-60s`，`exp<=now+10min`。
   - `POST /app/installations/<installation_id>/access_tokens`，body 至少：
     `{"repositories":["bridge","colab-lab","newapi","one-agent","okx"],"permissions":{"contents":"write","metadata":"read"}}`
   - 返回 installation token（不记录其值），有效期 1h；git 用 `x-access-token` 作为用户名。用毕 `DELETE /installation/token` 吊销。
10. 浏览器复核：App 的 Installations 页面应只列出五仓；`https://github.com/stickland1101/<repo>/settings/installations` 能看到该 App。若未来启用 rulesets，需 admin 决定是否把 App 加入 bypass；本 S0 不改保护设置。

## 7. 登记面清单

| 面 | 本 lane 动作 |
| --- | --- |
| 代码/模块 | 无 |
| schema / migration / DB | 无 |
| env / 配置键 | 无（未新增任何 `BRIDGE_*`） |
| lifecycle registry / shadow 行 | 无 |
| deploy / 镜像 / 服务 | 无 |
| 文档 | 仅新增 `docs/investigations/20261222/2026-12-22-cred-direct-s0-verify.md` |
| 外部面（只读引用，未改） | GitHub plan/rulesets/protection、R2、App 权限与 installation |

## 8. 冒烟节（真命令，不是 unit/build）

| 模块 | 确切命令 | 结果 |
| --- | --- | --- |
| 隔离取仓 | `git clone --single-branch --branch main <broker-url> /work/bridge-creddirect-s0` | rc=0；`--is-shallow-repository` = `false` |
| broker 健康 | `curl -sS -o /dev/null -w '%{http_code}' https://code.stickland.top/v1/cred/healthz` | `200` |
| 凭据自检 | `bridge cred doctor -json -capability-only` | `"ok": true`、`"ready": true`、`"mode": "full"`、version `4c29f40`、env `7/7 keys` |
| 五仓远端探测 | `git ls-remote <broker-url>/<repo>.git HEAD` | bridge rc=0；colab-lab/newapi/one-agent/okx rc=128（HTTP 403，capability 范围） |
| bundle 生成/校验 | `git -C /work/<repo> bundle create /tmp/.../<repo>-head.bundle HEAD && git bundle verify ...` | 五仓均 rc=0；字节见 §5 |

## 9. 新问题

1. **本 lane 的 capability 只覆盖 bridge**：其余四仓 `ls-remote` 403。现象/证据见 §3。影响：五仓的远端头、保护、rulesets 在本 lane 只能记 UNKNOWN；建议每仓独立 capability，或由主会话用直接凭据/browser 核实。
2. **one-agent 默认 bundle plane 装不下**：HEAD bundle 40,232,885 B（38.37 MiB）> 默认 32 MiB；浅克隆 50.86 MiB 也超。硬上限 256 MiB 仍可容纳。建议主会话决定提高 `bundle_max_bytes`、改用浅克隆/partial clone，或对 one-agent 单独取样。
3. **R2 语义与开通状态不可得**：无凭据/无登录态，且任务词本身可能指 Cloudflare R2、恢复层级 R2 或演练 R2。建议任务书明确，并在有 token 的宿主上跑 `wrangler r2 bucket list`。
4. **共享 checkout 在 lane 期间被其它进程改动**：`/work/bridge` 工作树 `du -sb` 从 29,949,199 B 变为 43,638,598 B，而 `.git` 保持 13,689,399 B。不是本 lane 的工作目录；再次说明必须用隔离 clone。（另：一次误写到 `/work/okx` 的临时 bundle 已立即删除，未留文件。）

## 10. 自核

- 只推 `fix/cred-direct-s0-verify-20261222`；不推 `main`/`beta`；不删分支。
- 推送后用 `git ls-remote origin refs/heads/fix/cred-direct-s0-verify-20261222` 自核；最终头记录在 lane_notify `done` 事件。

CRED-DIRECT-S0-VERIFY-DONE

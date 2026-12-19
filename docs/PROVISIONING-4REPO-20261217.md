# 四仓 lease-bootstrap provisioning（2026-12-17；2026-12-19 起含 okx）

分支：`fix/provisioning-4repo-20261217`（基线 main `aefb18c`）  
标记：`PROVISIONING-4REPO-DONE`

## 问题

协作租约轮换后的 `/work` 是空目录：`/work/bridge`、`/work/colab-lab`、
`/work/one-agent` 可能只有 `.pi/`，全树没有 `.git`；控制面挂载只含
`newapi`，且控制面 checkout 可能缺 `.git`/过期。把“控制面整包 tar push”
当唯一取码路径会让 lane 只能临时孤立 clone，无法满足四仓工作树验收。

## 修复（单一机制）

新增 `harness/workspace_provision.py`：bootstrap 期按 repo 独立做有界浅克隆。

* 工作区仓：`bridge` / `colab-lab` / `newapi` / `one-agent`（顺序与行为不变）
  + `okx`（2026-12-19 追加），URL 固定为
  `https://github.com/stickland1101/<repo>.git`。
* okx 的派发工作目录是 `/work/okx`（dispatch folder 62），所以 bootstrap 也按
  同一克隆配方落下 `/work/okx`（broker `insteadOf` + `cred-git-helper`，绝不
  匿名 clone github）。OKX lane 的隔离工作区仍走
  `okx_hygiene.clone_lane()`（只读镜像 + sparse-checkout + 硬链接
  `data/market` + 20 GiB 预检），两者职责不同：前者是常驻派发目录，后者是
  lane 独占可写工作区。
* 克隆参数：`git clone --depth 1 --no-tags --single-branch <url> <tmp>`，
  超时默认 300s；凭据只继承调用方 git 配置（`credential.helper`、
  `insteadOf`、HOME），不读/不写/不打印任何 token。
* **幂等**：目标已有 `.git` 直接跳过（不 fetch/reset）；已有非 git 目录
  （如 `.pi/`）保留现场、把 checkout 文件合入（不覆盖已有文件）。
* **单仓隔离/降级**：任一 repo 失败只写入证据（`failed[]`、每个 repo 的
  `status/reason/head/origin/grafted/error`，错误文本脱敏并截断 ≤300 字符），
  `run_workspace_provision` 不抛异常、不阻断 bootstrap/bridge 启动；空仓 lane
  仍保留自己的孤立 clone 回退。
* **证据**：bootstrap 输出
  `__BRIDGE_WORKSPACE_PROVISION__ {json}`，并落盘
  `/work/.colab-lab/workspace-provision.json`（含 `complete/degraded/
  provisioned/existing/failed/ok/head/origin`）。
* 复用同一源码：`colab_templates._WORKSPACE_PROVISION_TEMPLATE` 以 base64
  内嵌 `workspace_provision.py`；Colab bootstrap 在 staging/chromium 之后、
  `kill_old/start_bridge` 之前调用；`provider_bootstrap` kernel-blocking 在
  `ensure_chromium_deps` 之后、`load_token` 之前调用同一入口。

## 能力边界（必须如实记录）

现有 bridge cred-broker capability（七值 `BRIDGE_CRED_*`，无 repo 字段）按
exact-repo 签发，当前仅覆盖 `colab-lab`。因此在真实租约里：

* `colab-lab` 克隆成功可验证；
* `bridge` / `newapi` / `one-agent` 预期可能收到 403，被按单仓降级记录为
  `reason=auth_or_403`（本分支按要求未对这三个仓库实测 403）；
* 这不是“四仓已全部可克隆”的假绿：bootstrap 不再整包失败，但要让四仓在
  新租约中默认全部成功，需要 bridge 侧最小改动。

### bridge 侧最小改动清单（建议，不在本仓改）

1. cred-broker capability 签发/校验允许 repo 作用域集合（至少
   `stickland1101/{bridge,colab-lab,newapi,one-agent}`），或为每个 repo 分别
   mint 一个短 TTL capability；不要把 scope 写死为单个 `colab-lab`。
2. `/v1/cred/v1/git/git/github/<owner>/<repo>.git` 的 git helper 在拿到
   capability 时按 allowlist 放行上述 repo，并保留 fail-closed（不可回退 PAT）。
3. 审计日志记录 `cap_id/lane/lease/repo`（不含 token），提供过期前刷新；
   `BRIDGE_CRED_*` 契约若需要新增 `BRIDGE_CRED_REPOS` 字段，由 bridge 签发端
   与租约侧同步升级并加测试。
4. 若短期不能扩 scope：至少给四仓分别签发只读凭据（或把 lease bootstrap
   用独立只读 deploy key/credential.helper 注入到 `/work` 但不落明文）。

## 部署/合并同步清单

本分支只推 `fix/provisioning-4repo-20261217`，不合 main/beta、不部署、不删分支。

1. **合入顺序**：先合 `colab-lab`（本仓）main；再重建并推送 admin 镜像
   `ghcr.io/stickland1101/colab-lab:<new-tag>`；最后滚动重启 admin 容器。
2. **admin/控制面容器挂载（保持现状并确认，不在本仓代码内）**：
   * `-v ~/.config/colab-lab:/home/colab/.config/colab-lab`
   * `-v ~/.local/state/colab-lab:/home/colab/.local/state/colab-lab`
   * `-v ~/.config/bridge:/home/colab/.config/bridge`
   * `-v ~/.local/state/bridge:/home/colab/.local/state/bridge:ro`
   * `-v ~/newapi:/home/collin/newapi:ro`（现有 workspace-sync 源；只需挂
     `newapi`，即使其 `.git` 缺失也不影响本分支四仓 bootstrap 克隆；若还想
     让控制面兜底同步其它仓，需另加只读挂载，但这不是本修复的依赖）
   * `~/.local/state/bridge/lane-inbox` 与 `~/.local/state/colab-lab` 逻辑
     路径不变，按现有 compose/run 参数保留。
3. **租约执行端挂载/目录**：Colab runtime 无额外宿主挂载；需要可写的
   `/work`（全新 lease 可以是空目录），`WORKSPACE_REPOS` 克隆到
   `/work/{bridge,colab-lab,newapi,one-agent,okx}`，状态写
   `/work/.colab-lab/workspace-provision.json`。okx 的隔离 lane 仍按
   `docs/OKX-LANE-CHECKOUT.md` 使用 `/work/ref/okx.git` +
   `/work/.okx-lanes/okx-<id>`。
4. **admin 环境变量**（按现有部署保留）：`BRIDGE_CRED_URL`（公开 broker
   URL，不含 userinfo）；启用 capability 时 `COLAB_LEASE_GITCRED_CAPABILITY=1`
   与既有 `BRIDGE_CRED_*` 七值（token 只走 env/0600 文件，不进 argv/日志）。
   本分支没有新增必需 env；可选调参 `WORKSPACE_PROVISION_*` 当前使用默认
   depth=1/timeout=300s。
5. **重启/验证顺序**：admin 重启 → 等待 active lease 或轮换新 lease →
   查看 `__BRIDGE_WORKSPACE_PROVISION__` / `__BRIDGE_WORKSPACE_PROVISION_STATE__`
   日志与 `/work/.colab-lab/workspace-provision.json` → 再跑 lane 任务。

## 新租约 E2E 验收方法

```bash
# 1) 新租约（或清空 /work 的隔离 lease）启动后，在 lease executor 上：
for r in bridge colab-lab newapi one-agent okx; do
  test -d "/work/$r/.git" && echo "$r git=ok" || echo "$r git=MISSING"
  git -C "/work/$r" rev-parse --verify HEAD 2>&1 | head -1
  git -C "/work/$r" config --get remote.origin.url
  git -C "/work/$r" rev-list --count HEAD   # 期望 1（浅克隆有界）
done
python3 - <<'PY'
import json
p="/work/.colab-lab/workspace-provision.json"
d=json.load(open(p))
print("complete=", d["complete"], "degraded=", d["degraded"],
      "failed=", d["failed"], "provisioned=", d["provisioned"])
PY

# 2) 幂等/脏树保护：在任一仓改文件后重跑 bootstrap 或手动调用
python3 harness/workspace_provision.py --work-root /work
git -C /work/colab-lab diff --   # 既有脏改动仍在

# 3) 单仓缺源降级：用本地配置把 newapi URL 指向不存在路径，确认其余三仓正常、
#    newapi 状态 failed 且 bootstrap 未失败（见 tests/test_workspace_provision_4repo_20261217.py）

# 4) 回归：
python3 -m pytest -q tests/test_workspace_provision_4repo_20261217.py
```

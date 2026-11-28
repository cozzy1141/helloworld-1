# F 收尾报告：command-code 进 artifacts 清单（F1）+ Tier 1 turnretry live 验证（F2）

分支：`closeout-artifacts-turnretry-20261128`（colab-lab 侧为 F1；bridge 侧为 F2，见 bridge 仓同名报告）
基线：bridge main `de2fc63`；colab-lab main `32358d8`；控制器镜像 `78e335166661`（待本次更新）
协调员：F 组；时间：2026-11-28 19:31–（CST）

## F1. command-code 补进 artifacts-colab.json — DONE（离线）/ LIVE 验证见下

### 改动

`harness/artifacts-colab.json` 新增第 6 项（其余 5 项不动）：

```json
{
  "name": "command-code",
  "kind": "tar",
  "url": "https://raw.githubusercontent.com/stickland1101/bridge-artifacts/main/commandcode.tar.gz",
  "sha256": "15de5afb555a40966cc3fa55c7688bf92fe31e702505ea60e6b0d8f15586acbf",
  "dest_dir": "/work/commandcode",
  "members": ["commandcode/package.json", "commandcode/node_modules"],
  "required": false
}
```

### tarball 来源（bridge-artifacts `main@30abb16`）

- `npm install --prefix ./commandcode command-code@1.93.2`（285 packages，装完 188MB），`command-code --version` → `1.93.2`。
- 打包：`tar --dereference --hard-dereference -czf commandcode.tar.gz commandcode`（38,701,607 B，21,860 entries）。
- 关键修法：`.bin/command-code` 不能是 symlink，也不能是 dereference 后的拷贝——
  `_install_tar` 只装 `isfile()` 条目（symlink/hardlink 会被跳过），而 `dist/index.mjs`
  会 `import("./cli.mjs")`（相对自身位置解析），拷贝到 `.bin/` 下会报
  `ERR_MODULE_NOT_FOUND .../.bin/cli.mjs`（离线复现过）。现 `.bin/command-code`
  是 74 字节 sh wrapper：`exec node "$(dirname "$0")/../command-code/dist/index.mjs" "$@"`；
  其余 16 个 transitive `.bin` shims 已删（adapter 只用 `command-code`）。
- 校验：tarball 内 0 个非文件/非目录条目；`.bin/command-code` 为真实 0755 文件；
  `commandcode.tar.gz.sha256` sidecar 与 qoder 惯例一致。
- 提交：bridge-artifacts `4da976c → 03f6f90`（初版）→ `30abb16`（wrapper 修法）；
  raw.githubusercontent.com 实测 200，38,708,235 B。

### 离线验证（控制面，用 bootstrap 模板真实代码）

执行模板 `_BOOTSTRAP_TEMPLATE` 的 `ensure_artifact`/`ensure_artifacts`（本地 http 服务供包）：

- run1：`downloaded`；`command-code --version` → `1.93.2`（rc 0）；
  顶层 `package.json` 依赖 `command-code == 1.93.2`；装完 `node_modules/command-code/package.json` version `1.93.2`。
- marker `/command-code.sha256` 写入正确 sha；run2：`cached`；`ensure_artifacts()` → `{'command-code': 'cached'}`；
  manifest 记录 `status=cached` + 正确 sha。
- 负向：错 sha → `sha-mismatch`。
- ACP 冒烟：装完的 binary `acp` 子命令可答 `initialize`（protocolVersion 1，rc 0）。
- 全仓测试：`pytest tests/` **714 passed**，1 warning，23 subtests passed（115.99s）。

### 合入与部署（2026-11-28 19:56–20:01 CST，已完成并验证）

- 分支提交 `628a67f`（清单 + 本报告初版）推 `origin/closeout-artifacts-turnretry-20261128`；
  `--no-ff` 合 main：colab-lab main `32358d8 → a558d51`（ls-remote 核实）。
- GitHub workflow（docker.yml，推 main 触发）建镜像 `2523979e95e1`，
  digest `sha256:5f3ac59a4c1b36812b3502f1c0b07143ce02855c8f98bae6dbcb7d158361e196`，
  revision label `a558d51`，创建 2026-11-28 19:53:38 +0800。
- 控制器重建（脚本 `/tmp/redeploy_controller.sh`，本地副本 `~/workspace/f1-redeploy-controller.sh`）：
  旧容器 `603ddf3dba2a`（镜像 78e335166661）停/删；新容器 `4a75dc7a4fe6` 跑 `2523979e95e1`，
  约 15s 内 healthy；admin 复用既有 runtime（endpoint `m-s-use1d10-3kzgkp5lshc9`，kernel ready）；
  bridge-relay 未动。
- 部署前后状态：部署前 sessions 11/34、load 10.59、租约剩 7h22m29s；部署后 sessions 11/35、
  租约 `8ef89a2a3852` active、剩约 7h21m。容器内 `/app/harness/artifacts-colab.json` 已核实含 6 项，
  command-code 条目 sha 与清单一致。

### Live 验证（租约 8ef89a2a3852，至 2026-11-29 03:21）

- （待填，容量窗口排队中）探针删除 `/work/commandcode` 后走新清单 `ensure_artifacts` 恢复并验 `--version`。
  探针脚本 `/tmp/f1-probe.sh`（控制面，pid 234475，日志 `/tmp/f1-probe.log`）：等 F2 批处理跑完后，
  按 `admit=true` 开窗派一个 qoder-cn-remote 会话执行；marker `F1-COMMANDCODE-ENSURE-DONE`。
- 验证限度：本次不等轮转（租约剩 ~7h）；轮转后是否自动恢复**未实测**，待下次轮转复核。
  本次验证的是“新租约预同步/ensureArtifacts 路径”本身（与 bootstrap 同款代码 + 同款 tarball URL/sha）。

### 附带发现（不在本次范围，记下来）

- qoder 清单项有同类 latent 缺陷：`qoderclicn.tar.gz` 内的 `.bin/*` 是 symlink，
  `_install_tar` 会跳过；现网 `/work/qoderclicn` 疑似人工 npm 安装而非清单恢复。
  建议后续对 qoder 做同样处理（wrapper 或 harness 支持 symlink），本次不动 qoder。

## F2. Tier 1 turnretry 深层行为 live 验证 — 见 bridge 仓同名报告

本文件只记 F1；F2（确定性回退 / veto / retry-after 的可控故障注入验证）在 bridge 分支
`closeout-artifacts-turnretry-20261128` 的 `reports/closeout-artifacts-turnretry-20261128.md`。

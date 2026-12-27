# npm-claim 生产认领单（§2.3 执行包）

术语 session。本单只排序与定判据；生产动作由认领执行者在承载
a2a-server 的主机上逐闸门执行，**顺序不可交换**（尤其闸门 1→4→5→6）。
材料：`investigate.md`（引用矩阵/清单/接线点）、npm-dedup `REPORT.md`。
注：pkg 内文件无执行位（验收发现规则所致），生产使用先
`chmod +x` 或以 `python3`/`sh` 调用，下文命令按已 chmod 写。
本包文件：`hardlink_merge.py`(+测试)、`compose-*.patch`、
`acp_bun_preflight.sh`、`SPEC-REFRESH.md`、`codex_ref_check.sh`、本单。

省量口径：硬链接 0.3–0.5G 为未实测估算，codex-acp 删除 ~0.2G 待三证，
镜像层移出每版 -494M unique；全部以闸门内实测（du/df 差值）为准，
估算不进完成判据。

---

## 闸门 0：前置核查（只读，全部完成才进闸门 1）

动作：
1. 在将部署的树上复核 investigate 全部行号/接线点（本地副本与生产
   head 对齐 UNKNOWN）；确认承载 a2a-server 的主机（华为 vs temp
   分发端），后续闸门都在该主机执行，另一端同步方式当场定。
2. `du -sh ~/.codeg/npm-global ~/.local/share/bridge/agents /opt/bridge/acp-bun`
   基线三数 + npm-global 包清单留档（省量对账基线）。
3. 跑 `codex_ref_check.sh` 全文留档，逐包填三证模板
   （codex/deepseek/command-code 分开）。
4. 确认生产部署真源 compose vs containers.spec.json；确认
   `/usr/local/bin/claude-real`、`/opt/bridge/bin/claude-real` 是否存在
   （决定 agentwrap 改动是否真切换路径）。
判据：基线三数 + 三证模板 + 承载主机 + 部署真源，四项有记录；
任一 UNKNOWN 未清不清闸（可带 UNKNOWN 进后续只读部分，
但进入删除/接线类闸门前对应 UNKNOWN 必须清）。

三证闸门（逐包判，codex/deepseek/command-code 逐个判、不可一刀切，
三证为与关系，缺一不可）：
① agent_setting 中该包 enabled 关或无行，且命令不指向 npm-global；
② 配置文件无指向 npm-global 该包的引用；
③ 近 7 天 session 数 count=0。
任一证显示在用 ⇒ 不删；任一证 UNKNOWN ⇒ 不删，先补证。
回滚：无（只读）。

## 闸门 1：提取宿主 acp-bun 并冒烟（先于挂载与 agentwrap 代码）

动作：
1. 取 claude-agent-acp release v0.109.1 tarball（或从现镜像提取同版），
   sha256 对将部署树 `Dockerfile` ARG `CLAUDE_AGENT_ACP_SHA256`
   校验（副本值 `e6928844...b6ac70`，以生产树为准）：
   `acp_bun_preflight.sh --tarball <tgz> --tarball-sha256 <ARG值>`
   仅作 tarball 校验时 dir/pin 检查会 FAIL 属预期；或直接
   `echo "<ARG值>  <tgz>" | sha256sum -c -`。
2. 解到宿主 `/opt/bridge/acp-bun`，`chmod -R a+rX`，两二进制 0755；
   生成 pin 文件：
   `(cd /opt/bridge/acp-bun && sha256sum claude-agent-acp claude) > /opt/bridge/acp-bun.sha256sums`
3. 宿主冒烟：`acp_bun_preflight.sh /opt/bridge/acp-bun --pin-file /opt/bridge/acp-bun.sha256sums --smoke`
   （test -x + pin + `claude --version`；或以 ACP_BUN_SHA256 环境变量
   给 claude-agent-acp 期望 sha256 做单文件闸）。
判据：preflight rc=0 且 `--version` 输出与 pin 版本一致（v0.109.1
发布包）；宿主目录版本记入部署清单（此后 adapter 版本独立于镜像，
升级 = 换目录 + 重生成 pin + 重起 a2a-server 同批）。
回滚：删宿主目录 + pin 文件即可（此时尚无任何引用指向它）。
UNKNOWN：宿主 `/opt/bridge/acp-bun` 若已存在（闸门 0 第 6 项），
先核版本/sha 来源再决定覆盖或沿用，禁盲覆盖。

## 闸门 2：npm-global ↔ agents 硬链接合并（与闸门 1 无依赖，闸门 0 后可做）

动作：
1. dry-run 出清单并人工审：
   `hardlink_merge.py dry-run --src ~/.codeg/npm-global --dst ~/.local/share/bridge/agents --manifest <留档路径>`
   审 bytes_reclaimable 与 entries（应以 SDK 原生二进制等大文件为主；
   .js/.json 默认排除——noresume 原地改写风险，禁 `--no-default-excludes`
   上生产）。跨文件系统时脚本直接拒绝（rc=2），此时停下报句柄，
   不许改用拷贝冒充合并。
2. `hardlink_merge.py apply --src ~/.codeg/npm-global --dst ~/.local/share/bridge/agents --manifest <留档路径>`（manifest 先行落盘）。
3. 对照：`du -sh` 两根 + `df` 差值；冒烟：codeg 新建 pi-remote
   session 跑通一轮 + bridge agent create 一次（如适用）。
判据：linked 数与 dry-run planned 一致、failures=0；du/df 差值与
bytes_reclaimed 量级一致（差值明显小于 reclaimable 时查 nlink/
其它引用，不许以估算 0.3–0.5G 充数）；冒烟 session 真行通过。
回滚：`hardlink_merge.py rollback --manifest <manifest> --preview` 先审、
再去掉 `--preview` 恢复独立副本（内容/mode 按 manifest，sha 复核）；
或删一留一亦无损。回滚后 du 应回到闸门 0 基线量级。

## 闸门 3：codex-acp 等包逐包删除（三证齐备才删，逐包独立）

动作：仅对闸门 0 三证模板结论「三证齐备可进删除认领」的包，
删 npm-global 内该包副本（记录 pin 版本与路径）；三证任一
「在用/UNKNOWN」的包不删，回报句柄。
判据：删后 codeg 新建 pi-remote session 冒烟通过 + df 实测差值
与该包闸门 0 体积一致。
回滚：按 pin 版重装该包；涉及 claude-agent-acp 时重跑
`codeg-adapter-noresume.sh`。注意删 npm-global 副本 != 停用
codex-remote driver（仓内 pin 2.12.0 仍登记，agents/租约副本不动）。

## 闸门 4：bind-mount 接线 + a2a-server 冒烟（闸门 1 通过后）

动作：
1. 应用 `compose-acp-bun-bindmount.patch`（先 `git apply --check`，
   hunk 位置与生产树不符时停下对账，禁手改凑行号）。
2. 按 `SPEC-REFRESH.md` 刷新 containers.spec.json，`--check` rc=0，
   spec diff 只有 a2a-server volumes 新增挂载（+hash）。
3. 启动前 `acp_bun_preflight.sh /opt/bridge/acp-bun --pin-file /opt/bridge/acp-bun.sha256sums`
   必须 rc=0；rc!=0 中止启动
   （空挂载遮蔽镜像副本 = 崩溃循环）。
4. 只重起 a2a-server（其余 control service 不挂、不动；glibc 三件套
   挂载保留）。容器内引用 `-acp-command`/`CLAUDE_CODE_EXECUTABLE`
   零改动，同路径命中宿主副本。
判据：a2a-server healthy（healthz）+ 一次真实 turn 经
`/opt/bridge/acp-bun/claude-agent-acp` 跑通（200/healthy 单独不算）；
容器内 `ls -l /opt/bridge/acp-bun` 与宿主 pin 一致（只读挂载，
容器内写应失败可作旁证）。
回滚（回滚点 1）：撤 compose 挂载行 + 重刷 spec + 重起 a2a-server，
回到镜像内副本——前提是当前镜像仍带 acp-bun 层，故闸门 6 必须
晚于本闸门至少一版。宿主目录不删。

## 闸门 5：agentwrap 代码版发布（闸门 1 通过后，禁止提前）

动作：发布含 `claudeLocalBin` 改指 `/opt/bridge/acp-bun/claude`
的版本（npm-dedup tgz 改动；本包不含该代码）。宿主路径就位前
发布会使本地 claude 解析静默落 LookPath 兜底/失败，故顺序写死。
判据：发布前集成树补跑 `go vet`（REPORT 自标 UNKNOWN，未补不算
验证通过）；发布后宿主本地 claude 解析命中 `/opt/bridge/acp-bun/claude`
（或闸门 0 已证 claude-real 前置候选存在、该改动实际不切换，
则记录该事实，不强行判据）。
回滚：回退上一版二进制/镜像；宿主 acp-bun 目录保留不动。

## 闸门 6：删镜像 acp-bun 层（晚于闸门 4 冒烟至少一版）

动作：
1. Dockerfile control 阶段删 `COPY --from=executor /opt/bridge/acp-bun ...`
   及对应 `chmod/test -x` 校验（改为校验挂载或移除）；
   executor 阶段 acp-bun 构建保留（executor 镜像仍用，改挂载不在本单范围）。
2. 同批改注：entrypoint-a2a-server.sh「镜像内已带」注释改为挂载来源；
   `.cnb.yml`「executor 只作为 stage 供 control COPY acp-bun」注释同步，
   防下任误删 executor stage。
3. 新镜像部署时闸门 4 的 preflight 仍为启动前置（此时无镜像副本兜底，
   preflight 失败 = 不启动，宁停不崩溃循环）。
判据：新镜像 a2a-server healthy + 真实 turn 通过；镜像体积差值
实测（预期约 -494M unique，以实测为准）；preflight 在部署链中
确有执行记录（日志行），不是只写在文档里。
回滚（回滚点 2）：部署上一版带层镜像 tag（keep live+1 内）或
保留宿主目录继续挂载；宿主目录本身永不随回滚删除
（删了两条回滚路全断）。

---

## UNKNOWN 清单（认领时逐项清，来源 investigate 汇总）

1. 本地副本与生产 head 对齐 UNKNOWN，全部行号生产树复核（闸门 0）。
2. 三份副本当前体积、npm-global 包清单 UNKNOWN（闸门 0 du）。
3. 硬链接全等交集字节 UNKNOWN，0.3–0.5G 未实测（闸门 2 dry-run 清单定数）。
4. codex/deepseek/command-code enabled + 近 7 天 session UNKNOWN
   （闸门 0 三证，逐包判）。
5. agent_setting/session 表真实列名 UNKNOWN（codex_ref_check 先
   schema 后查询，禁照抄模板列名）。
6. claude-real 前置候选与宿主 acp-bun 是否已存在 UNKNOWN（闸门 0/1）。
7. 生产部署真源 compose vs spec UNKNOWN（闸门 0 定，闸门 4 双刷消除影响）。
8. 承载 a2a-server 主机（华为/temp）及另一端宿主目录同步 UNKNOWN（闸门 0 定）。
9. `go vet` 未完成（闸门 5 发布前补跑）。
10. 拆分后宿主/租约（/work/acp-bun）acp-bun 版本对账口径 UNKNOWN
    （闸门 1 起版本记入部署清单，升级三处对账当场定口径）。
# containers.spec.json 生成器刷新说明（npm-claim bind-mount 接线）

## 事实（本地副本实证，生产树复核）

- `deploy/docker/containers.spec.json` 是生成物，**禁手改**：手改会与
  compose 双写漂移，下次生成即被覆盖或掩盖 compose 未改的事实。
- 生成器 `deploy/generate_container_spec.py`：docstring 自述
  "Generate the declarative container spec from compose.control.yml"，
  默认 `--compose deploy/docker/compose.control.yml`、
  `--out deploy/docker/containers.spec.json`；`build_spec()` 以
  `yaml.safe_load` 读 compose 逐 service 翻译（含 volumes），
  另有 `--check`：out 与现生成结果不一致时 rc=1 并打印
  `container spec out of date`。
- 消费方：`deploy/deploy-bridge.py`（investigate 副本 grep 实证）。
  **生产部署真源是 compose 还是 spec，UNKNOWN**（investigate UNKNOWN 7）：
  接线前先确认；无论哪条为真源，compose 改完都必须刷新 spec，
  使两份一致，消除该 UNKNOWN 的实际影响。

## 刷新步骤（与 compose patch 同批提交/部署）

```sh
# 1. 应用 bind-mount patch（在将部署的树上，先 git apply --check）
git apply --check compose-acp-bun-bindmount.patch
git apply compose-acp-bun-bindmount.patch

# 2. 刷新 spec（仓库根目录执行；需 PyYAML）
python3 deploy/generate_container_spec.py

# 3. 校验：--check 必须 rc=0，且 a2a-server volumes 含新挂载
python3 deploy/generate_container_spec.py --check
grep -c '/opt/bridge/acp-bun:/opt/bridge/acp-bun:ro' deploy/docker/containers.spec.json
# 期望 >=1；为 0 说明生成器未吃到 compose 改动，停下查因，禁手改 spec 凑数。

# 4. diff 审阅：spec diff 应只有 a2a-server volumes 新增一行（及随之的
#    per-container hash 变化）；出现其它 service 变化 = compose 有计划外
#    改动或生成器版本漂移，先对账再部署。
git diff deploy/docker/compose.control.yml deploy/docker/containers.spec.json
```

## 本地验证证据（2026-12-25，独立副本 tmp-npm-claim-impl）

- patch 对副本实文件 `patch --dry-run -p1` + 实应用均干净（hunk @@ -140，
  a2a-server volumes）。
- 对 patch 后 compose 跑生成器：新 spec 含
  `/opt/bridge/acp-bun:/opt/bridge/acp-bun:ro`（旧 spec 不含）；
  `--check` 对新 spec rc=0、对陈旧 spec rc=1
  （`container spec out of date`）——闸门可判读，非摆设。

## 回滚

撤挂载时同批：`git revert` compose patch → 重跑生成器 → `--check` rc=0 →
重起 a2a-server。只撤 compose 不刷 spec（或反之）都会留下双写漂移，
回滚判据以两文件 diff 均回到挂载前为准。

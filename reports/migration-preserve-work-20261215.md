# 迁移保留 `/work` 隔离区（pre-Stop rescue）

分支 `fix/migration-preserve-work-20261215`，基线 `a336453`（main）。
标记 `MIGRATION-PRESERVE-WORK-0428-DONE`。

## 1. 问题与根因

租约迁移/轮转只保证 Pi 会话和“活会话 CWD / 控制面仓库清单”里的工作区被拉回。
agent 在 `/work/<lane>`、`/tmp/lane-*` 里自建的工作目录不在任何清单里，旧 runtime
Stop 后整棵消失；`betapush0128` 已实证，本任务执行期间也再次复现（见 §5）。

bridge 侧 `cmd/acp-remote/migrate_preserve*.go` 已负责它自己迁移路径上的
`work.patch`/untracked/隔离目录 tar；colab-lab 的这一层补的是 **StopLease 之前**
由控制面主动触发的抢救，且在 bridge beta 未部署时也能工作。

## 2. 实现

### 2.1 扫描与候选来源

`harness/rotation_rescue.py` 新增隔离目录抢救，来源按优先级叠加：

1. `isolation_dirs`：调用方显式给出的 lane 目录；
2. `bridge session ps` 的活会话 CWD 中 `/work/*`、`/tmp/*` 顶层目录；
3. 旧 runtime 只读扫描：`bridge exec -backend <旧后端> -tasks off -- python3 -c`，
   扫描 `/work` 与 `/tmp` 顶层目录。`/work` 收所有非基础设施目录；`/tmp` 只收
   名字像 `lane`/`colab-`/`okx-`/`share-bundle`/`betapush`/`migration` 等，或
   最近改过且带 git 仓库的目录。输出用起止标记包住，bridge/serve 启动日志不会
   混入解析；扫描器只读元数据，不创建/删除远端文件；
4. 扫描被 draining 拒绝时的兜底：从已拉回的 Pi JSONL 转录里反查 `/work`、`/tmp`
   路径（只取顶层目录，`/tmp` 仍要求名字像工作目录）。

去重按规范化绝对路径；`..`、相对路径、根目录、越界路径拒绝；候选按 mtime 倒序，
最多 8 个。工作区清单里的 `/work/<repo>` 不会重复当隔离目录拉。

### 2.2 落点与预算

`<state>/rescue/<lease_id>/<UTC ts>/` 下新增：

```
pi-sessions/                 # 原有
isolation/work/<lane>/       # 整棵，含 .git（未提交改动/未推 commit 都在）
isolation/tmp/<lane>/        # 整棵
workspaces/<repo>/           # 原有
MANIFEST.json                # summary 原样，含 isolation_* 字段
```

总预算默认 120s、单项 60s、扫描 15s；有工作区候选时给工作区预留最多 30s
（`WORKSPACE_RESERVE_S`），避免 8 个 lane 目录把仓库抢救饿死。任何失败只记日志，
绝不阻塞 `StopLease`。

### 2.3 控制器与开关

- `rotation_controller._derive_rescue_outcome` 单独计入
  `isolation_ok`/`isolation_failed`/`isolation_skipped`；旧 summary 没有这些键时
  行为不变。`rescue_outcome` 日志与持久化 entry 增加隔离字段。
- `harness/admin_app.py` 生产接线传入 `isolation_roots_from_env()`。
- `COLAB_RESCUE_ISOLATION_ROOTS`：冒号分隔的扫描根，默认 `/work:/tmp`；空串关闭。
  非法项丢弃；全非法等价于关闭，避免误扫 `/`。
- 扫描 `bridge exec` 的 `BRIDGE_LEASES` 指向临时空文件，避免 Stop 时本地旧租约
  的 draining 标志把只读扫描挡掉；健康/过期/内存等其它准入仍由 bridge 判定。

## 3. 测试

```bash
python3 -m pytest -q tests/test_rotation_rescue.py \
                 tests/test_rotation_controller.py \
                 tests/test_rotation.py \
                 tests/test_lease_staging_bundle_20261215.py
# 385 passed, 8 subtests passed in 19.25s
```

分类结果（同一分支）：

```text
tests/test_rotation_rescue.py + tests/test_rotation_controller.py   265 passed
tests/test_lease_staging_bundle_20261215.py                         10 passed
```

新增用例覆盖：扫描 JSON 只解析标记内、坏 JSON/相对路径/`..`/越界跳过、按 mtime
去重、`COLAB_RESCUE_ISOLATION_ROOTS` 默认/空串/非法项、显式+session+scan 三源
合并与 `isolation_source`、扫描失败回退、隔离拉取失败仍继续工作区、`/work` 仓库
不重复、8 个上限、Pi 转录兜底、控制器 isolation-only `ok`/失败 `partial`/
skip-only `failed`。

全量 `python3 -m pytest tests -q` 曾启动，但在约 3% 时被本次会话迁移中断，未作为
验收依据；相关测试与 staging 已全部通过。

## 4. 迁移保留路径证据

在当前 runtime 上直接运行扫描器片段（只读）：

```text
candidates_total 7
/work/lane0428-08   git=["repo"]
/tmp/lane0428-08    source=scan
```

即：旧 runtime 的 `/work/lane0428-08` 会被识别为隔离目录（含 `repo/.git`），
`/tmp/lane0428-08` 也会因 `lane` 名称被识别；Stop 前 rescue 会把两者整棵拉到
`<state>/rescue/<lease_id>/<ts>/isolation/{work,tmp}/lane0428-08/`。

## 5. 新问题

1. **执行本任务期间连续发生迁移，旧 `/work/lane0428-08`、`/tmp/lane0428-08` 被清空**
   - 证据：hostname 依次为 `c9eac8140162`、`2e459e78e3e1`、`cf90d87f7271`；
     每次迁移后旧路径均不存在，仅 Pi 转录还在；已从转录重放改动并先推送分支。
   - 影响：正好证明本任务要修的丢失路径；也说明 rescue 代码必须在 Stop 前已部署，
     且“先 push 再跑长测试”是必要的。
   - 建议：尽快把本分支合入/部署；长测试前先提交推送；后续把 transcript 反查
     接到自动恢复流程，而不是只靠人工重放。
2. **全量测试耗时明显长于租约窗口**
   - 现象：全量 `pytest tests` 在约 3% 处出现 1 个失败（未定位），随后会话迁移
     中断；相关 385 项全过。
   - 影响：无法在本租约内给出全量 PASS/失败基线对比。
   - 建议：在稳定控制面或更长租约上跑全量，并对基线做同样失败集合 diff；不要把
     全量结果混入本分支验收。

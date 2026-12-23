# 磁盘 P0：retention apply 未启用根因核查与安全启用清单（0848）

- Lane/branch: `fix/disk-retention-check-0848-20261223`
- Marker: `DISK-RETENTION-CHECK-0848-DONE`
- Repo: `bridge`
- Isolation checkout: `/work/bridge-disk-retention-check-0848-0848`（独立 clone，非共享 `/work/bridge`）
- Session tmp: `/tmp/disk-retention-check-0848-0848`
- Base: `origin/main @ 02af4fc3`（已含 disk-retention apply-r2 / enable-r2 / retention-apply-prod）
- Settlement: **SETTLED-PENDING-MERGE**；生产 apply/磁盘实际状态仍为 **UNKNOWN**（不判 PASS）
- 性质：只读代码/配置核查 + disposable dry-run/apply 冒烟。**未删除任何生产数据、未改任何生产配置、未在生产路径执行 `--apply`。** 本支只加本报告。

## 0. Gate0

| 条件 | 观测 | 结果 |
|---|---|---|
| hostname 不是 `hcss-ecs-47d5` | `6e4bc90348a5`（会话迁移前后分别为 `d3ab7aa25196`；均不是控制面主机名） | PASS |
| `/work` 存在 | `drwxr-xr-x 14 root root ... /work` | PASS |
| 磁盘预检 `df >= 20G` | `overlay 108G total, 1.8G used, 106G avail, 2%` | PASS |
| broker remote | `/work/bridge` origin 为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`insteadOf` 含 `https://github.com/`、`git@github.com:`、`https://cnb.cool/`、`git@cnb.cool:` | PASS |

执行器磁盘不是控制面磁盘：任务书的控制面 `5.4G/86%` 与 `0803` 报告的水位观测不能由本执行器的 `df` 替代；控制面水位见第 1 节。

## 1. 现网只读证据（不写生产）

通过 codeg workspace MCP 只读控制面挂载（`control_host=hcss-ecs-47d5`），未执行任何生产命令。

| 检查 | 结果原文/摘要 | 判读 |
|---|---|---|
| `supply-watermark-alerts/78-milestone-20261223T010308Z.json` | `df_free=4.9 GiB < 5.0 GiB`，`ts=2026-12-23T01:03:08Z`，`host=hcss-ecs-47d5` | 当前磁盘仍紧张；5 GiB 是 supply 告警线 |
| `supply-watermark-alerts/71-milestone-20261223T001609Z.json` | `df_free=4.5 GiB < 5.0 GiB`（0803 报告同一水位） | 与 0803 一致 |
| policy `watermark` | `low_below_gib=9.5`、`critical_below_gib=8.5`（`deploy/disk-retention-policy.json:32-33`） | 4.5-4.9 GiB 已在 **critical** 线下 |
| `~/.local/state/bridge/disk-retention-heartbeat.json` | `FileNotFoundError` | 无任何一轮（含 dry-run）运行证据 |
| `~/.local/state/bridge/disk-retention-shadow.json` | `FileNotFoundError` | 无 dry-run shadow 清单 |
| `~/.local/state/bridge/disk-retention-state.json` | `FileNotFoundError` | 无状态文件 |
| `~/.local/state/bridge/disk-retention.log` | `FileNotFoundError` | 无调度日志 |
| `~/.local/state/bridge/lane-inbox/disk-watermark-alerts` | `FileNotFoundError` | policy 告警 lane 从未被 retention 写入 |
| `~/.local/state/bridge/bridge.db` / `-wal` / `.bak-pre493e724-20261223` | `731713536` / `58784192` / `656105472` B（约 1.35 GiB 家族） | bridge.db 家族仍是最大单一体量（0803 归因已结算） |
| `~/.local/state/bridge/session-git` | 存在，数千快照 | 该根存在，可被 retention 处理 |
| `~/.local/share/codeg`、`~/.pi/agent/sessions`、`~/.local/state/colab-lab` | `FileNotFoundError` | policy 的转录/备份根在当前控制面视图不存在 |
| `crontab.bak-*` | 只见 `crontab.bak-2026-11-23`，其内容不含 disk-retention 行 | 无近期部署脚本运行痕迹；当前 crontab 仍不可见 |
| 控制面工作区 `/home/collin/bridge` | HEAD 为 `refs/heads/bridge-commandcode-keysplit-20261126`；`deploy/` 只有 `codeg-mcp-workspace.py` | 宿主上的旧 checkout **不含** disk-retention 脚本；若部署取自它则无法启用 |
| 控制面容器 OS | Alpine 3.22.8；无 `/etc/cron.d`、无 `/etc/systemd`；busybox cron 使用 `/etc/crontabs` | 调度目标可移植性是真实风险（宿主调度面不可见，见新问题） |

`docs/lifecycle-registry.md:103` 当前已把 `disk-retention-dryrun-owner` 登记为 “production apply enable is UNKNOWN (no control-plane heartbeat/log/state evidence)”，与本观测一致（此前的“已启用”声明已被纠正）。

## 2. 根因判定（按证据强度排序）

### R1（已证实，直接根因）：调度没有运行，连 dry-run 都没有

`disk-retention.py` 每一轮（含 dry-run）都会原子写 heartbeat；dry-run 还会写 shadow。四个运行产物（heartbeat/shadow/state/log）全部缺失，policy 告警 lane 也不存在。因此不是“apply 被门挡住”，而是**统一 retention 在当前控制面状态路径下从未运行**；apply 自然不可能被证明启用。

排除项：**apply gate 不是根因**。policy `apply_gate.enabled=true`、`ack=keeper-reviewed-dryrun`（`deploy/disk-retention-policy.json:10-13`）；gate 只在缺/错 ack 时 rc=2 零写入（实测见第 4 节），带正确 ack 可正常 apply（第 5 节 `APPLY_RC=0`）。`max_reclaim_bytes_per_round`、hard expiry（`2026-12-28`）当前也都不是阻断因素。

### R2（已证实，独立根因）：即使 apply 跑起来，部分类别也是 no-op

policy 指向的 `~/.local/share/codeg/acp-transcripts`、`~/.pi/agent/sessions`、`~/.local/state/colab-lab/session-backups` 在控制面视图不存在。工具对缺根是**非致命**（计入 `missing_roots` 后 rc=0 继续）。所以如果只装调度而不核对根，heartbeat 可能显示成功，但转录/session-backups 实际未被治理。启用前必须解释这些根是“确实没有数据”还是“路径映射不对”。

### R3（未证实，接线风险）：安装目标与宿主调度器可能不匹配

`install.sh` 默认写 `/etc/cron.d/bridge-disk-retention`（Debian/Ubuntu 形态）。控制面工作区是 Alpine，busybox cron 读 `/etc/crontabs/<user>`；若安装器在 Alpine 环境执行，文件不会被 cron 消费。宿主机的当前 crontab、`/etc/cron.d`、systemd unit 从执行器/控制面容器不可见，故**调度文件是否存在仍是 UNKNOWN**，但 R1 的运行产物缺失说明它没有生效。

### R4（未证实，版本风险）：宿主旧 checkout 不含 retention 模块

`/home/collin/bridge` 停在前述 2026-11 分支，`deploy/` 只有 `codeg-mcp-workspace.py`。若宿主从该 checkout 执行安装/检查，`deploy/disk-retention.py`、policy、`install.sh` 都不存在，只能是“旧版未接线”。

## 3. 可执行启用清单（keep / 水位 / 回滚）

以下命令由主会话/keeper 在控制面主机执行；本 lane 不执行。所有路径以实际部署 checkout 为准（下面用 `~/bridge`）。

### 3.1 启用前只读预检（必须全绿）

```bash
cd ~/bridge
git rev-parse --short HEAD
ls deploy/disk-retention.py deploy/disk-retention-policy.json deploy/disk-retention-cron/install.sh
python3 - <<'PY'
import json
p=json.load(open('deploy/disk-retention-policy.json'))
print('apply_gate', p['apply_gate'])
print('watermark', p['watermark']['low_below_gib'], p['watermark']['critical_below_gib'])
print('shadow_exit', p['shadow']['exit_date'])
PY
for d in ~/.local/share/codeg/acp-transcripts ~/.pi/agent/sessions \
         ~/.local/state/colab-lab/session-backups ~/.local/state/bridge/session-git \
         ~/.local/state/bridge/lane-inbox; do
  [ -e "$d" ] && echo "OK      $d" || echo "MISSING $d"
done
crontab -l 2>/dev/null | grep -nE 'disk-retention|session-archive|session-backups|disk-watermark|transcript-retention' || true
sudo crontab -l 2>/dev/null | grep -nE 'disk-retention|session-archive|session-backups|disk-watermark|transcript-retention' || true
systemctl list-timers --all 2>/dev/null | grep -E 'disk-retention|session-archive|session-backups|disk-watermark|transcript' || true
```

任何 `MISSING` 根必须先解释/修正；任何未注释的旧 retention 调度必须先由 `deploy/retention-converge.sh` 收敛。

### 3.2 keep（不可放宽）

| 类别 | 现值（policy） | 说明 |
|---|---|---|
| 单轮回收上限 | `max_reclaim_bytes_per_round=2147483648`（2 GiB） | 默认有有限帽；不放宽 |
| session-backups | `max_count=3`、`max_age_hours=24`、`max_total_bytes=1 GiB`、`migration_gate=SETTLED-SESSIONS-MIGRATED` | 迁移门缺失时 fail-closed，不删 |
| session-git | `keep_per_session=8`、`settled_after_hours=24`、`latest_max_age_hours=72`、history 64 MiB | 只回收已结算且已推/已合的 |
| lane-inbox | 已结算 done lane 超 72h；告警 lane 永远保留 | gap/重复/畸形/未知一律保留 |
| bridge.db | lane_events/lane_inbox 30 天或 20 万行；WAL `TRUNCATE` | 显式维护 CLI，dry-run 零写 |
| 转录 | 14 天归档、归档保留 90 天、尾部未结算/近期 mtime 不碰 | 压缩后先校验解压+sha256+索引再删原文件 |
| 保护面 | codeg 数据路径；镜像 live+2 回滚 | 命中即 skip |

### 3.3 水位

- `low_below_gib=9.5`、`critical_below_gib=8.5`；当前 4.5-4.9 GiB 已 critical。
- 不要为了“让告警消失”而调高阈值；应启用保留并核实实际回收。normal 档只归档，low/critical 才启用备份裁剪、session-git、lane-inbox、DB 维护；critical 才删过期归档。
- 告警 lane 为 `disk-watermark-alerts`，critical 写 `kind=blocked`、marker `DISK-WATERMARK-CRITICAL-ALERT`；恢复到水位以上才写 recovery/done。

### 3.4 先 dry-run，再单行 apply

```bash
# 1) dry-run 预览（真实水位，不注入）
python3 ~/bridge/deploy/disk-retention.py --disk-path / \
  --shadow-records ~/.local/state/bridge/disk-retention-shadow.json \
  --heartbeat ~/.local/state/bridge/disk-retention-heartbeat.json
# 审核 summary.tier、in-flight/uncertain skip、shadow would_delete/would_reclaim_bytes

# 2) 安装 dry-run 调度（默认安全档）
sudo bash ~/bridge/deploy/disk-retention-cron/install.sh --enable
sudo bash ~/bridge/deploy/disk-retention-cron/install.sh --check
# 等一个 tick（15min）后确认 heartbeat mode=dry-run 且新鲜

# 3) 审核 shadow 后，替换为唯一 apply 行（不是手工加第二行）
sudo bash ~/bridge/deploy/disk-retention-cron/install.sh \
  --enable --apply --apply-ack keeper-reviewed-dryrun
# 首轮 apply 前该 check 会如实失败（缺 apply heartbeat），这是预期
sudo bash ~/bridge/deploy/disk-retention-cron/install.sh \
  --check --apply --apply-ack keeper-reviewed-dryrun --require-fresh
```

systemd 二选一（不要和 cron 同时启用）：

```bash
bash ~/bridge/deploy/disk-retention-cron/install.sh --enable --apply \
  --apply-ack keeper-reviewed-dryrun --systemd-dir ~/.config/systemd/user --activate
```

### 3.5 首轮 apply 后 ≤24h 验收

```bash
cat ~/.local/state/bridge/disk-retention-heartbeat.json   # mode=apply, apply_gate=passed, halted=false
sudo bash ~/bridge/deploy/disk-retention-cron/install.sh --status
# 第二轮幂等：reclaimed_bytes 应为 0 或仅新到期项，且无 apply-failed/error
```

出现任何异常立即进入 3.6。

### 3.6 回滚（先停写，再恢复 dry-run）

```bash
# 立即止血（unattended 调度用文件标记；手工命令用 env）
touch ~/.local/state/bridge/disk-retention.disabled
# 或：export BRIDGE_DISK_RETENTION_DISABLED=1

# 停掉受管 apply 调度（二选一，按实际 owner）
sudo python3 ~/bridge/deploy/retention-apply-prod.py --exit-schedule \
  --cron-file /etc/cron.d/bridge-disk-retention
# 或：sudo bash ~/bridge/deploy/disk-retention-cron/install.sh --disable

# 恢复 dry-run 预览并核对
sudo bash ~/bridge/deploy/disk-retention-cron/install.sh --enable
sudo bash ~/bridge/deploy/disk-retention-cron/install.sh --check
grep -vE '^[[:space:]]*(#|$)' /etc/cron.d/bridge-disk-retention 2>/dev/null | grep -- '--apply' \
  && echo 'FAIL: apply line still active' || echo 'OK: no active apply line'
```

回滚不得删除数据、不得写假的 watermark recovery。当前 main 的 `retention-apply-prod.py` 提供 `--exit-schedule`；带 0600 evidence 的 `--rollback` 在已结算未合支 `fix/disk-retention-verify-0833-20261223`（依赖 0733），合入后可改用 `--rollback`/`--rollback-to-dry-run`。hard expiry `2026-12-28` 后 `--apply` 会 rc=2 零写入，必须在此之前完成切流或移除调度。

## 4. 先失败验收（fail-first）

| 场景 | 确切命令（隔离目录，$D=mktemp -d） | 期望 | 实测 |
|---|---|---|---|
| 缺 ack 的 apply 必须零写 | `python3 deploy/disk-retention.py --root $D/root ... --apply` | rc=2，`apply_gate=blocked reason=missing-ack`，无 heartbeat | `BLOCKED_RC=2`；`BLOCKED_HEARTBEAT=absent` |
| escape 必须全停零写 | `BRIDGE_DISK_RETENTION_DISABLED=1 python3 deploy/disk-retention.py ... --apply --apply-ack keeper-reviewed-dryrun` | rc=0，`escape=on halted=true reclaimed_bytes=0`，树不变 | `ESCAPE_RC=0`；`{'escape':'on','halted':True,'reclaimed_bytes':0}`；`ESCAPE_TREE_UNCHANGED=yes` |
| critical dry-run 只写 shadow | `python3 deploy/disk-retention.py ... --disk-free-bytes 0 --no-alert` | rc=0，`tier=critical mode=dry-run`，数据树不变，shadow 有 would-delete | `DRY_RC=0`；`would_delete=1 would_reclaim=5881`；`DRY_TREE_UNCHANGED=yes`；`DRY_SHADOW_WRITTEN=yes` |
| apply check 缺 heartbeat 必须失败 | `install.sh --check --apply --apply-ack keeper-reviewed-dryrun --cron-file $D/cron` | rc=1 | `CHECK_MISSING_HEARTBEAT_RC=1` |
| apply check 有真 apply heartbeat 才通过 | 同上，heartbeat 落盘后 | rc=0 | `CHECK_WITH_HEARTBEAT_RC=0`，`age=0s` |
| timer 必须真激活 | enable-r2 acceptance 的 fake systemctl | rc=0 且执行 `enable --now` | `SYSTEMD_TIMER_SMOKE_RC=0` |

## 5. 冒烟（现有模块真跑；本支无代码修改）

| 模块 | 确切命令 | rc | 结果原文 |
|---|---|---|---|
| `deploy/disk-retention.py` | `python3 deploy/test_disk_retention.py` | 0 | `Ran 19 tests in 395.462s` / `OK` |
| apply gate | `python3 deploy/test_disk_retention_apply_gate.py` | 0 | `Ran 5 tests in 1.653s` / `OK` |
| cron/systemd installer | `python3 deploy/test_disk_retention_cron_install.py` | 0 | `Ran 12 tests in 29.838s` / `OK` |
| enable R2 接线 | `python3 deploy/test_disk_retention_enable_r2.py` | 0 | `Ran 5 tests in 7.439s` / `OK` |
| apply 生产包装 | `python3 deploy/test_retention_apply_prod.py` | 0 | `Ran 8 tests in 19.189s` / `OK` |
| 端到端 acceptance | `bash scripts/acceptance/disk-retention-enable-r2-20261223/run.sh` | 0 | `APPLY_RC=0`；`ASSERT ok mode=apply reclaimed=34937 backups=3`；`CHECK_WITH_HEARTBEAT_RC=0`；`CHECK_MISSING_HEARTBEAT_RC=1`；`SYSTEMD_TIMER_SMOKE_RC=0`；`SMOKE_RC=0` |

说明：本支是纯报告，无修改模块；上表是对现有 retention 模块的真实 CLI/关键路径调用（非仅 unit/build），fixture 全在 `mktemp` 隔离树，未读写生产路径。生产 apply 冒烟按任务约束**不做**，生产状态保持 UNKNOWN。

## 6. 登记面清单

- **registry**：无新增行。既有 `disk-retention-dryrun-owner`（`docs/lifecycle-registry.md:103`）已登记模块、escape、hard expiry 与 cutover；本支只加核查报告，不新增 operator surface。该行的 production enable 已为 UNKNOWN，本次证据支持该状态。
- **env**：无新增。沿用 `BRIDGE_DISK_RETENTION_DISABLED`、`BRIDGE_DISK_RETENTION_APPLY_ACK`、`BRIDGE_DISK_RETENTION_MAX_RECLAIM_BYTES`、`BRIDGE_DISK_RETENTION_DISABLED_FILE`。
- **双写面**：无新增 writer。`deploy/disk-retention.py` 仍是唯一破坏性 retention writer；旧 archive/backups/watermark/transcript 调度由 `deploy/retention-converge.sh` 收敛。本支没有运行任何 writer。
- **与在飞/已结算未合支冲突面**：无文件冲突（本支只加 `reports/disk-retention-check-0848-20261223.md`）。语义依赖：`fix/disk-retention-verify-0833-20261223` 的 `--rollback`/smoke driver 尚未合入 main；本报告把 `--exit-schedule` 作为当前 main 的回滚路径，并在 3.6 标注 0833 合入后的增强路径。
- **schema/表登记**：无变更。沿用 policy `bridge-disk-retention-policy/v1`、heartbeat `bridge-disk-retention-heartbeat/v1`、shadow `bridge-disk-retention-shadow/v1`、watermark alert `disk-watermark-alert/v1`；无新表。

## 7. READINESS 轻表

| 资源 | 存在/形态 | 不存在/空/旧版时行为 | 欠账 |
|---|---|---|---|
| `disk-retention.py` + policy | 当前 main 有 | 旧 checkout 没有 -> 无法启用（观察到 `/home/collin/bridge` 是旧分支） | 核实宿主实际 deploy 源 |
| heartbeat | **缺失** | `--check --apply` 必须 rc=1（当前 main 严格）；旧版可能 fail-open | 生产无 heartbeat，apply 不可证明 |
| shadow | **缺失** | dry-run 会创建；apply 不依赖它 | 无 dry-run 审核材料 |
| state/log | **缺失** | 首次运行创建；logger 由调度重定向创建 | 无运行历史 |
| `disk-watermark-alerts` lane | **缺失** | 首次 critical 运行创建；失败只记 `alert_error` 不影响回收 | 无告警消费证据 |
| 转录/`.pi`/session-backups 根 | **缺失** | `missing_roots` 后继续 rc=0，类别 no-op | 启用前必须解释/修正 |
| session-git / lane-inbox / bridge.db | 存在 | 可正常进入计划 | 无 |
| 宿主 crontab / `/etc/cron.d` / systemd | **UNKNOWN**（容器外） | 若目标不被调度器消费 -> 永不运行 | keeper 现场核对 |
| 旧双写手 | crontab 备份含 `session_backup_cron.sh`、`~/.pi` rsync；当前 crontab UNKNOWN | `retention-converge.sh` 只退役已知 unit/`/etc/cron.d`/session-backups 行；未匹配的旧 writer 可能继续竞争 | 扩展退役模式或现场清理 |
| hard expiry | `2026-12-28`，未到期 | 到期后 apply rc=2 零写入 | 需在到期前切流或移除调度 |

## 8. 新问题

1. **生产磁盘已 critical，但 retention 零运行证据**：heartbeat/shadow/state/log/alert lane 全缺失；`df_free` 仅 4.5-4.9 GiB。影响：P0 磁盘压力没有被统一 retention 可证明地覆盖。建议：keeper 在控制面核对 crontab/systemd，先跑一次真实 dry-run。
2. **policy 根与实际控制面目录不匹配**：转录、`.pi`、session-backups 根不存在，即使 apply 也会部分 no-op。建议启用前加根预检/映射核对。
3. **调度目标可移植性**：安装器默认 `/etc/cron.d`，控制面容器是 Alpine/busybox cron（`/etc/crontabs`）。若安装器在 Alpine 侧执行，调度不会生效。需宿主侧证据确认，不能假设。
4. **旧双写手未完全收敛**：`retention-converge.sh` 不覆盖 `session_backup_cron.sh` 与 `~/.pi` 双向 rsync 行；当前 crontab 不可见。
5. **宿主 checkout 过旧**：`/home/collin/bridge` 不含 disk-retention 模块；若它是部署源，必须先更新，否则任何启用命令都不可执行。

## 9. 结算

- 只推 `fix/disk-retention-check-0848-20261223`；不推 main/beta，不删保护分支。
- 未改生产配置、未删生产数据、未在生产路径 apply。
- 生产 apply/磁盘状态：**UNKNOWN**（控制面现状只到只读水位与运行产物缺失证据）。
- 状态：**已结算待合 (SETTLED-PENDING-MERGE)**；完成仍需合入 beta 并按第 3 节在控制面启用/验收。

DISK-RETENTION-CHECK-0848-DONE

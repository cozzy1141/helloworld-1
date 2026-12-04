# SNT3-SENTINEL-DONE — 哨兵槽接线报告

- 远端仓库：`https://github.com/stickland1101/colab-lab.git`
- 分支：`feat/snt3-sentinel-slots-20261204`（仅分支，未合 main）
- Marker：`SNT3-SENTINEL-DONE`
- 本 lane 只交付代码与测试；未激活任何真实 Kaggle 哨兵。

## 0. Gate0 与边界

Gate0 已通过：凭据 staging 复制为 `~/.config/git/credentials`、权限 0600，显式远端 `git ls-remote ... HEAD` 返回 rc=0。报告不记录凭据内容。

宿主 `/tmp/kaggle-s3-hostpatch-20261204.diff` 中的 TTL 7200 部分不折入本分支；只实现哨兵部分。真实哨兵的接班 kernel 标记与实测 expires 由看守在今晚杀验迁移落地后执行。

## 1. 骨架 checkpoint

- [x] sentinel 模块与报告骨架（360e16d）
- [x] Kaggle 多租约接线
- [x] ModelScope 记录模式
- [x] Colab 账号豁免与可见性
- [x] 停止条件、版本 regime 事件
- [x] 定向/全量测试及基线失败集对账

## 2. 实现

全部落在 `harness/sentinel.py`（无 provider API 副作用，纯策略）+ `tests/test_sentinel.py`：

- 泛化标记：`normalize_marker`/`load_marker`/`marker_lease` 接受
  `{"leases":{id:{provider,slot,mode,since}}}`，并兼容旧单 `lease_id` 格式
  （缺省 provider=kaggle, slot=0, mode=busy, since=0；v2 同名条目优先）。
- 空标记=现行为：缺文件/空文档/`{"leases":{}}` 一律归一为 `{"leases":{}}`，
  `is_sentinel` 为 False、`apply_policy` 原样返回记录（单测锁定）。
- Kaggle 槽 2 默认哨兵：`sentinel_slot` 在 `max_concurrent>=3` 时返回槽 2
  （否则 None）；`generation_mode`/`kaggle_sentinel_mode` 按代际奇偶在
  busy/idle 间轮换；`sentinel_policy`/`apply_policy` 置
  `expires_at=start+13h`、`drain_at=expires_at`（无 drain 窗口）、
  `skip_drain`、`skip_successor_preopen`。
- 接班只在 lost 后：`takeover_allowed` 要求哨兵且 `status==lost`；
  active/starting/stopped/draining 一律 False（含模拟 tick 序列单测）。
- ModelScope 记录模式：`provider_mode("modelscope")=="record"`，接班触发关
  （lost 也不接班），标记只做记录；同样 `skip_drain`。
- Colab 哨兵账号：`COLAB_SENTINEL_ACCOUNTS=(cozzy1147, cozzy1180)`，
  `drain_exempt`/`mark_colab_sentinel` 排空豁免并写入
  `sentinel`/`skip_drain`/`sentinel_account` 标记。
- 停止计数：`survival_death_count` 按 provider+mode 层计 death/lost 行，
  `disabled_reason`/`should_disable` 在 `n>=20` 或启用满 14 天时停用。
- pi_version 与 regime 事件：`detect_pi_version`（env `PI_VERSION` 优先，
  回退包元数据）、`record_event`/`regime_event` 追加 JSONL 事件行，
  每行带 `pi_version` 与 `regime` 字段。

## 3. 验收证据

- 定向单测：`python3 -m pytest tests/test_sentinel.py -q` → **19 passed, 0 failed**
  （标记泛化/空标记、槽 2 与代际轮换、13h 无 drain 策略、lost 后接班、
  模拟 tick 序列、记录模式、Colab 豁免、≥20/层与 14 天停止、事件记录）。
- 双侧全量对账（同环境 python3.13/pytest 8.4.2）：
  - 分支 `feat/snt3-sentinel-slots-20261204`：25 failed / 1193 passed
  - main `fb149d8` 基线：25 failed / 1174 passed
  - 失败集逐行 diff：**对称差 = 0**（25 个失败双侧完全一致，均为环境性
    缺包/可选依赖断言，与本改动无关）；通过数差 +19 即本文件新增 19 例。
- 检查点推送：10c8476（推送链验证）→ e1bc69f（helpers）→ f497718/eca1983/
  1a0d56d/0743115/145fc99（测试分块 + record_event 空路径修复），均只推本分支。
- 分支头：`145fc99`（本报告提交后更新为最终头），未合 main，未部署，
  未激活任何真实哨兵。

SNT3-SENTINEL-DONE
turn_end: done

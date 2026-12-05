# PLUG-PROVIDER 复验 FAIL 修复（feat/plug-provider-20261206）

完成标记：**PLUG-PROVIDER-FIX-DONE**

裁决：**PASS**（复验 §6.2 dash schema 唯一阻塞已修复转绿，§5 pi 默认已切 1.8.0，
双边全量失败集对称差 0；分支-only，未合 main）

- 被修分支：`feat/plug-provider-20261206`，Gate0 头 `c3aebfbb5f34d58954a53535dc80f85acbc622ed`
- 复验报告：`verify/plug-provider-20261206` @ `3723c4602ced47fafa292cdd74fc658b0ade3b7a`
  的 `reports/plug-provider-reverify-20261206.md`（裁决 FAIL）
- 远端（显式 URL，未从任何租约文件推断）：
  `https://github.com/stickland1101/colab-lab.git`
- 后端落点：pi-remote（本会话即是）；网关主位 Tinsel，未切模型
- 工作树：`/work/colab-lab-plug-provider-20261206`

## Gate0（通过）

| 项 | 结果 | 证据 |
| --- | --- | --- |
| 凭据落位 | PASS | `mkdir -p ~/.config/git`；`/work/credstage/.git-credentials` 拷入 `~/.config/git/credentials` 并 `chmod 600`（`~/.git-credentials` 同源亦可达） |
| `git ls-remote` 显式 URL rc=0 | PASS | `feat/plug-provider-20261206`=`c3aebfb…22ed`；`verify/plug-provider-20261206`=`3723c46…e3b7a`；`main`=`90c0dde…9413df1b`（与复验收尾一致） |
| 骨架先行 | PASS | 先推骨架检查点 `4a26d2e`（仅本报告占位）并 ls-remote 回读一致，再改代码 |

## main 漂移与 rebase（两段，均无冲突）

1. 起手 rebase：基点 `e9ddb03` → 当时 `main` `90c0dde`，4 提交干净重放。
2. 跑测期间 `main` 再漂移 `90c0dde` → `5f5372e`（colab-blocking-bootstrap 合入，
   仅触 `executor_lease.py`/`test_executor_lease.py` 等 8 文件）。复核：
   `git merge-tree --write-tree --name-only origin/main HEAD`（新 main）→ **rc=0、
   无冲突路径**（tree `46de6f7…`）；随即二次 rebase 到 `5f5372e` 成功，
   rebase 后 merge-tree tree 仍为 `46de6f7…`（与 rebase 前预演一致），rc=0。
   全量双边亦随之在新基线 `5f5372e` 重跑（见下「全量双边 v2」）；
   旧基线 `90c0dde` 的双边结果一并记录在案作交叉印证。

## 修复 1（复验 §6.2 FAIL）：publish_dash_state 补齐冻结契约三键

`harness/provider_lifecycle.py:publish_dash_state` 输出改为契约形状并保留全部旧键：

- `updated_at`：新增，int 秒，与旧键 `updated` **同值**（同一次 `now`）；
- `backends`：该 provider 全部生命周期记录的数组（按 `name` 定序，确保所选
  记录在列），每项 `{name,state,exec_endpoint,region,size,
  balance:{amount,runway_h}}`，另镜像 `provider/kind/profile/instance_id`
  （`balance` 子项在余额查询失败时为 `{amount:null,runway_h:null}` 保持形状）；
- `events`：所选记录 `history` 映射的 `[{ts,kind,note}]`（`kind` 取
  history 的 state），无秘密；
- 向后兼容：旧扁平键集 `{version,updated,provider,name,kind,profile,state,
  balance,runway_h,amount,instance_id,region,size,exec_endpoint}` 全部保留、
  值不变（`balance` 顶层仍为原始返回值/None）；原子写 0600 不变。

新增契约断言用例 `test_dash_state_matches_frozen_contract_schema`
（双后端 fb-1/fb-2：键集超集、`updated_at==updated`、backends 子字段与
值、events 子字段与 `active` 事件、旧键齐全、落盘==返回值、token 不落盘），
并保留原 `test_dash_state_publishes_balance_runway_state` 不动。

### 最小复现（复验 §6.2 原脚本，修复前→后）

修复前（rebase 后未修代码上实测，与复验输出逐字一致）：

```
['amount','balance','exec_endpoint','instance_id','kind','name','profile',
 'provider','region','runway_h','size','state','updated','version']
{'provider': True, 'kind': True, 'updated_at': False, 'backends': False, 'events': False}
```

修复后（同脚本）：

```
{'provider': True, 'kind': True, 'updated_at': True, 'backends': True, 'events': True}
backends= [{"name":"fb-1","provider":"fakebox","kind":"resident",
  "profile":"vm-systemd","state":"active","instance_id":"i1", ...
  "balance":{"amount":100.0,"runway_h":12.5}}]
updated_at==updated: True   REPRO_GREEN
```

## 修复 2（复验 §5 附注）：pi 默认切 1.8.0

`harness/provider_bootstrap.py` 的 `DEFAULT_PI_PACKAGE` 由
`@earendil-works/pi-coding-agent@1.5.2` 改为 `@1.8.0`（原 :60，注释精简后
常量在 :59，与存量 `executor_lease.DEFAULT_PI_PACKAGE=1.8.0` 一致）；
同步更新两处受影响测试的默认版本断言（`test_spec_defaults_match_contract`
的版本、`test_vm_systemd_install_script_contents` 的脚本含版本），
不然「默认」断言会与新默认自相矛盾。渲染实测：
默认 spec → `PI_PACKAGE='@earendil-works/pi-coding-agent@1.8.0'`、
`PI_VERSION='1.8.0'`，脚本内无 `1.5.2`。

## 测试证据

### 定向（二次 rebase 后复跑，全绿）

| 套件 | 结果 |
| --- | --- |
| `test_executor_lease` | **89 passed**（新 main 增至 89，原 84 全过） |
| `test_provider_lifecycle`（四门/幂等/落盘恢复/offboard 顺序/dash） | **16 passed**（含新增契约用例） |
| `test_plug_provider_bootstrap` | **14 passed** |
| `test_prized_provider` | **17 passed** |
| `test_claim` + `test_kaggle_lease` + `test_modelscope_lease` | **145 passed**（36+55+54） |
| 合计 | **281 passed** |

其中 dash 键集断言两用例单独复跑亦绿（旧用例兼容 + 新契约用例）。

### 全量双边 v2（基线 = 当前 main `5f5372e`，同参数
`python3 -m pytest tests -q -p no:cacheprovider`）

| 侧 | 提交 | 结果 |
| --- | --- | --- |
| 被修分支 | `815a6e0`（二次 rebase 到 5f5372e 后） | `25 failed, 1347 passed in 1390.02s (0:23:10)` |
| 基线 | `5f5372e`（当前 main，detached worktree） | `25 failed, 1300 passed in 546.17s (0:09:06)` |

失败集 `comm -3` 输出为空（对称差 **0**，两侧各 25 条逐条同名、逐字相同）；
1347 − 1300 = **47** = 原 lane 46 新用例 + 本次 1 条契约用例。
基线 1300 = `90c0dde` 时 1295 + 新 main 的 `test_executor_lease` +5 用例，互证无漂移混入。

### 全量双边 v1（基线 = `90c0dde`，二次漂移前记录，交叉印证）

| 侧 | 提交 | 结果 |
| --- | --- | --- |
| 被修分支 | `21546e5`（rebase 到 90c0dde 后） | `25 failed, 1342 passed in 1438.86s` |
| 基线 | `90c0dde` | `25 failed, 1295 passed in 468.80s` |

失败集 `comm -3` 输出为空（对称差 **0**，25 条逐条同名，且与复验在
`e9ddb03` 基线记录的 25 条 ID 集完全一致）；+47 passed = 原 46 新用例 + 本次 1 条契约用例。

## 密钥面

修复 diff（4 文件）扫描 `ghp_/sk-/PRIVATE KEY/api_key=/password` 等形态 **0 命中**；
dash 输出仅公开元数据，token 不落盘（用例断言 + 最小复现无 token 字段）。

## 提交链（本分支独有，rebase 后）

| 提交 | 说明 |
| --- | --- |
| `ff2915a` | skeleton(plug-provider)（原 lane） |
| `cdd961f` | feat(plug-provider)（原 lane） |
| `21110b2` | docs(plug-provider) final report（原 lane） |
| `f30cbd7` | skeleton(plug-provider-fix) 骨架先行（推送后 rebase） |
| `815a6e0` | fix(plug-provider): dash 冻结契约三键 + pi 默认 1.8.0 |
| （本报告批） | 见文末 ls-remote 回读 |

远端回读头：修复批 `815a6e086ef38123720bdd281854051f49f848b6` 已以显式 URL
`ls-remote` 回读一致（rc=0，`main`=`5f5372e…`）；本报告批提交后再次 ls-remote
回读核对，值见完成消息（报告内不自引用本批头）。

PLUG-PROVIDER-FIX-DONE

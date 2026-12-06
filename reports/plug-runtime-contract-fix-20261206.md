# plug-runtime 复验 FAIL 项修复（Item 5/6，20261206，分支-only）

状态：骨架检查点（SKELETON，先推后干活；终稿标记见文末，骨架阶段不作结论）

## 身份与边界

- 任务：修复独立复验 3723 `PLUG-RUNTIME-REVERIFY` 的 Item 5（partial FAIL）、Item 6（partial FAIL）；Item 1–4、7 PASS 不回改。
- 被验基线：`feat/plug-runtime-20261206` @ `a80587072554593b0202a6e37d392738b54bc927`
- 修复分支：`fix/plug-runtime-contract-20261206`（分支-only；不合 main、不部署、不重启任何容器/进程）
- 显式远端（唯一认）：`https://github.com/stickland1101/bridge.git`（不从租约文件推断远端）
- 实际后端与主机名：执行端原生工具面 hostname `fb4f7d79cbca`（root，独占克隆目录 `/work/plug-runtime-contract-20261206`）；控制面仅作 workspace_info 查询，未在控制面构建/打包。
- 当前 `main` 写者为移动端合入刀 3753：本 lane 不碰其文件面（dash 移动端 CSS 面）；交叉处登记串行处置（见 §5 待清点）。
- 构建只走执行端或 GitHub Actions；禁控制面构建、禁本地打包镜像。

## Gate0（先行）

- 凭据：`mkdir -p ~/.config/git` 后从 `/work/credstage/.git-credentials` 复制为 `~/.config/git/credentials`（源在执行端 `/work/credstage` 可达；值未回显）。任务所指双路径任一可达即过。
- `git ls-remote https://github.com/stickland1101/bridge.git …` rc=0，读回：
  - `HEAD` = `main` = `2a109960c59f6e5456ea19dbe7f885e2dfb61d81`（Gate0 时点）
  - `feat/plug-runtime-20261206` = `a80587072554593b0202a6e37d392738b54bc927`
  - `verify/plug-runtime-20261206` = `2ff966bf9c1f86897c3718670e53f1ce59fee816`
  - `fix/plug-runtime-contract-20261206`：Gate0 时不存在（本 lane 新建）
  - 对照（只读）：`feat/plug-ui-20261206` = `9b7ad891617b8dacd38b34c233878f01bcc4f578`
- 独占克隆：`git clone --filter=tree:0 --no-checkout <显式URL> /work/plug-runtime-contract-20261206` rc=0；随后 fetch `feat/plug-runtime-20261206`/`verify/plug-runtime-20261206`/`main`，自 `feat` 头建 `fix/plug-runtime-contract-20261206`。
- 骨架先推：本文件骨架提交后 push 并以 `ls-remote` 回读分支头一致，再实施修复。

## 1. 复验报告回读（3723）与源码定位（待回填实测）

复验报告：`verify/plug-runtime-20261206` @ `2ff966b` 的 `reports/plug-runtime-reverify-20261206.md`（219 行）。

- Item 5 FAIL（partial）：对象字段正确；生产接线 `cmd/bridge/relaygroups.go:106` 的 `LifecycleLogf: func(line string){ log.Printf("%s", line) }` 给 JSON 行加标准 log 时间戳前缀，与 §8.2「纯 JSON」不符；dash 解析器（plug-ui 分支 `internal/dash.ParseLogLine`，本被验分支/main 中不存在）把真实带前缀注册行及 legacy `REGISTER OK name=prized` 行误判 `provider=colab, inferred=true`。
- Item 6 FAIL（partial）对照表（复验 §6）：
  | 位置 | plug-runtime（被验） | colab-lab publish |
  | --- | --- | --- |
  | top.updated_at | string RFC3339 | int 秒（另有旧键 `updated` 同值） |
  | backends[].health_ok/load/mem_pct/sessions/lease | 有（resident lease=null） | 无 |
  | backends[].balance | `{amount,currency,runway_h}` 或 null | `{amount,runway_h}` 对象（无余额子字段 null），无 currency |
  | backends[] 额外键 | 无 | `provider,kind,profile,exec_endpoint` 镜像键 |
  | events[] | `{ts:string,event,backend,detail}` | `{ts:int,kind,note}` |
  | top 额外键 | 无 | `version,updated,name,profile,state,balance,runway_h,amount,instance_id,region,size,exec_endpoint`（旧扁平镜像） |
  - 复验建议：ts/updated_at 统一 int 秒、events 统一 `{ts,event,backend,detail}`，colab 旧扁平镜像可保留为兼容额外键；收敛需三 lane 定口径。
- 本 lane 裁决原则（待逐项登记）：以 dash 消费端（plug-ui `ProviderStatus.UpdatedAt int64`、`ProviderEvent.TS int64`、events `{ts,event,backend,detail}`、balance `{amount,currency?,runway_h}`）与 colab publish 的 int 秒口径为消费契约——改实现而非改已冻结消费契约；colab 侧不产 health 系/旧扁平镜像属发布侧可选额外键，不倒灌进本仓 producer（逐项写明）。

源码面初定位（待 §2/§3 实测确认）：
- `cmd/bridge/relaygroups.go:106` LifecycleLogf 接线；`internal/relay/relay.go` LifecycleLogf 通道与回落 Logf；`internal/relay/lifecycle_test.go` 纯捕获通道测不出生产前缀。
- `internal/executor/lifecycle.go`：`StatusSnapshot.UpdatedAt string`、`StatusEvent.TS string`、`BalanceStatus.Currency`、`HealthView→BackendStatus{health_ok,load,mem_pct,sessions,lease}`；`internal/executor/lifecycle_test.go`、`cmd/bridge/executor_onboard_test.go` 现断言口径。
- dash 解析器：`feat/plug-ui-20261206:internal/dash/logparse.go`（未合并入 main/feat 本基线）；本 lane 只做「解析器侧同步核对」——以真实注册行样本核对其判定，源码修复面若需改解析器须登记与 plug-ui lane 串行（本分支无此文件，不擅自引入整份 plug-ui 代码）。

## 2. Item 5 修复（待回填）

- 方案（二选一，终稿写明理由）：拟去时间戳前缀——生产接线改用 flags=0 的 logger 直写 stderr/stdout 同通道（或等价纯写），使生命周期行行首即 `{` 纯 JSON；旧文本 relay 日志仍走带时间戳 `log.Printf("relay[<id>] …")` 不受影响。
- dash 同步核对：真实注册行样本（prized/register/resident）喂 plug-ui 解析器逻辑须判 provider=prized、inferred=false；legacy `name=` 行的处置登记（改解析器属 plug-ui 面/串行，或在本仓 producer 侧保证结构化行纯 JSON 后 legacy 误判不再是结构化视图入口）。
- 回归单测：覆盖生产接线 helper 输出行首 `{` 且可经 JSON 解析得到 prized/register 行样本（含真实注册行原文形态断言）。

## 3. Item 6 修复（待回填）

- 逐字段裁决表（改实现/改契约+理由）：events 子字段、ts/updated_at 类型、balance.currency、health 系字段、额外镜像键。
- 契约一致性单测：以复验对照表为准绳，断言顶层键、backends 键集、events 键集与类型（int 秒）、balance 键面、health 系键面。

## 4. 双侧回测（待回填）

- 候选（fix 分支头）vs main 同步重跑 `go test ./...`（执行端）；失败集逐名对称差 = 0；flake 隔离复跑并逐字记录；构建不走控制面、不本地打包镜像。
- 注：main 在回测期间可能被 3753 移动端合入刀推进——回测所用 main 头以 ls-remote 回读为准并记录；若回测时 main 已变，终稿登记所用 main 头与对称差口径。

## 5. 交叉面与串行登记（待回填）

- dash 移动端 CSS 面归 3753，本 lane 不碰；dash 日志解析面归 plug-ui lane（`logparse.go` 不在本基线），交叉处置在此登记。
- colab-lab publish 侧（外部仓 `harness/provider_lifecycle.py`）不在本仓可改面；本 lane 对齐 producer 口径，publish 侧旧扁平镜像/缺 health 系的收敛由其 lane 处置并登记。

## 6. 分支头回读

- 骨架推送前 fix 分支头 = `feat` 头 `a80587072554593b0202a6e37d392738b54bc927`；骨架提交后以 ls-remote 回读（终稿回填）。

<!-- 终稿标记（骨架阶段不启用）：PLUG-RUNTIME-CONTRACT-FIX-DONE -->

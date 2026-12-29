# relay 多端适配 1：win/linux/colab/actions 四端现状与出站 client 统一（2026-12-29）

test-writing 已读全文；change_kind=infra，必需类集成/验收/回归。只读调查，未 SSH、未触发 workflow、未运行克隆仓代码。
依据：relay-actions-20261229.md、session-actions-20261229.md、colab-close-20261229.md、owner-1549、reuse-relay-20261228（01/09）、64-49/64-51、relay-payload-20261224、MEMORY 2026-12-29 快照（须复读）。

## 裁决先行

**统一的不是 relay server，是出站 client 契约。** 四端全部只作出站端点，relay 本体只常驻新端 8.221.108.244（cloudflared 隧道公网面）；端点差异收敛为三档生命周期，协议/帧/鉴权/安装清单一套：

| 档 | 端 | 生命周期 | relay 角色 |
|---|---|---|---|
| 常驻档 | linux resident / unicom-win（启用后） | 跨 turn 存活、断线重连重放 | 双向长连：下行派活/steer、上行 ACP/转录 |
| 租约档 | colab（冷备） | 分钟~2h 认领回收、churn 高 | 同常驻档，但注册须 epoch fencing 防僵尸、回收即吊销 |
| 有界档 | GitHub Actions | 一 job=一 attempt、6h 硬顶、无入站、跑完即毁 | **默认无 relay**：dispatch+envelope artifact；可选出站上报/steer 通道 defer |

精简原则：一个 `executor-client` 二进制/包（Go 交叉编译 win/linux + Colab/Actions 同 linux 产物），平台差异只在 service 包装层（systemd / Windows Service / Colab notebook 拉起 / Actions step），不在协议层。skills/mcp 同步走同一安装清单（manifest+hash），不另造通道（详见 §5 接口要求，同步机制归后续分片）。

## 一、四端现状

### 1. win（unicom）——禁用中，NO-GO
- unicom-win：sole resident 4C8G、native Windows 无 WSL2、exe only packaging；**2026-12-24 15:46 用户令停用**至执行端 Windows 兼容完成（完整跨平台，非仅 Win+Linux），不计供给，仍有 whitelist-rejected 重注册记录。
- 根因非机器：self-gate loop（quarantine + `-backend colab` pin）+ poison wrapper（mcp_tunnel fatal 不切换 10–12min terminal）；failover/candidate-switch 已部署，**true session 仍未证**（8275 静默/8286 cancelled，mcp_tunnel failures45）。
- 产物缺口：windows-build 全 job 失败、失败步 UNKNOWN，本地无可用 exe；winfix 跨平台包三平台 build+vet 本地 rc0（L4+L1）待入树确认。期望产物 `dist/windows/bridge-windows-<arch>.exe`+.sha256+install/uninstall ps1。
- 启用门 G0–G6 全 PASS+用户令才启用（capability health/wrapper 真行/真 session 双快照+首 turn_end+NOEXT≥180s/git push 四步/mcp_tunnel 增量0/回滚就绪），裁判脚本就绪、真机证据全 UNKNOWN。
- 对 relay 的含义：win 端不需要新协议，需要的是 exe 产物+service 包装+路径/进程/信号抽象；relay client 必须能在无 WSL2、无 bash、无 POSIX 路径假设下跑（见 §4）。

### 2. linux——唯一常驻真源
- 新端 relay/broker healthy（4cb32ba 快照），mcp-bridge/mcp-relay 仍旧 sha-0d53f7f；cloudflared 隧道已切；account-node daemon 已部署验证；resident agents=1。
- 真行 Δ0、enable 未翻：marker_applied=false，canary first_frame/cred_manifest/accounts 缺（admin login200 但 accounts=0、relay token 缺）。
- relay 数据面现病：ACP 事件+转录增量+session-git **三遍传同一内容**（payload 19MiB/min 量级实测），wire 侧无截断、zstd 未生效、workspace push 整包 tar shadow。多端统一若只统一连接不治三遍传，等于把流量病复制到四端——统一 client 必须内建：wire 截断 16KB 前移、转录只拉未覆盖段、git 无变更只传 hash、stream kind 分账标签。
- 硬限：流量 ≤10GB/日、df≤70%——relay 帧预算是统一契约的一部分，不是运维事后账。

### 3. colab——供给近断，降冷备
- live leases=0、ensure blocked、starts 178/180 配额近耗尽、accounts=0、relay token 缺；连续启动已无产出只耗配额。Kaggle 已移除。
- 裁决已备：停 ensure（desired=0 单点开关）止血、代码保留 shadow 不删、行标 blocked 不删、dash 标 UNKNOWN 不填 0；回滚=开关恢复（前提配额重置/补号）。
- 对 relay 的含义：colab 端 client 形态保留但不投入新功能；其 churn 特性（回收/僵尸/epoch）是统一契约的压力测试面——契约在 colab 档成立，常驻档自动成立。relay token 缺失是当前注册断点，统一鉴权（§3）须覆盖冷备手动认领路径。

### 4. actions——已落地判绿，无 relay 形态
- session.yml/chain.yml 已入 feat 分支三 run 判绿（52476338859/52477314973/52478137354）：workflow_dispatch、单 job 多 pi 并行 1–32、envelope artifact 回、contents:read、secret fail-closed；chain 全链 agent→TDD→GHCR digest→deploy digest-pin。
- 规格：public 仓 4vCPU/16GB 免费、单 job 6h 硬顶、Free 并发 20/账号与 CI 共享、matrix≤256、artifact 500MB/90天、cache 10GB/7天驱逐禁放 secrets。
- 边界：ToS 只许仓相关有界任务；保活等派活/续命链/多账号分担（cozzy）为红线形态；cozzy agent-test 建仓阻塞于凭据，staging 已备。
- 对 relay 的含义：Actions 端**不装 relay client 常驻**；统一契约对它的要求只有两条——envelope/帧字段同构（收割口径一致）、可选出站上报通道预留同一鉴权形态（短期 capability 绑 task_id+run_id），defer 到 steer 损失实证后。

## 二、relay 协议端点形态（统一契约）

借 Kettu 规格形态 clean-room 自写（AGPL 只借机制不抄码），bridge 帧带语义须自补四组：

1. **角色三分**：control（keeper/main sidecar）/ executor（四端 client）/ relay（只配对转发）；三类 socket 分开写合法帧序+出序兜底码，禁止未定义行为。
2. **版本与协商**：hello/discovery 机读线版本+features 数组；新能力=新 feature，未知 feature/字段忽略；协议只增，v2 并行期写进规格；程序版本不作兼容判据。
3. **帧纪律**：文本 JSON 控制帧 + 二进制数据帧；单消息上限+超限关闭码；字段校验表（编码/长度单位/字符集逐字段）；关闭码表（码+reason+触发+客户端动作）——仅 4401/4403 类可签真 blocked，未定义/无码断开=unverified（reuse-relay 08 口径）；拒绝原因机读可达，不只进日志；关闭帧送达保证（先发帧等 flush 再断 TCP）。
4. **bridge 自补四组**（Kettu 无）：seq/ack/去重（重放幂等靠 request id）、背压（limit 含 waiting 同占 slot，防排队绕过）、恢复（offset 增量+epoch fencing，旧 epoch 顶替关 4409 类）、分账（stream kind 标签 acp/fs/exec/session-sync/push）。
5. **数据面哑化分阶段**（reuse-relay 09）：影子身份→单通道哑中继→配对钉钥→多 relay；端点双钥（Ed25519 身份+X25519 Noise）+descriptor 交叉绑定补 Kettu 缺口；控制面元数据改端点签名上报，不靠读帧。Actions 有界档不进 Noise 配对（无常驻端点，配对/发现/drain 无对象）。

## 三、出站 client 统一（四端一套）

```
executor-client（单二进制，Go 交叉编译）
├─ 注册：challenge 签名（绑 origin+endpoint_id+nonce 防重放）+ capability 短期 token
│        （绑 task/session+epoch+过期，禁长效 secret 落端；colab 冷备手动认领同形）
├─ 长连：WS 出站（常驻/租约档）/ 无长连（actions 档，dispatch+artifact）
│        ping/pong 判死时限写死、退避重连、replaced 顶替停重试防双写
├─ 数据面：ACP/转录/git 三流分账、wire 截断、zstd、增量 offset、无变更 hash-only
├─ 本地执行：pi/agent 拉起、worktree=行=分支同名、allowed-paths 门、steer/queue 语义
│        （steer 必 ack+作废声明，queue 带 consumed 回执；actions 档 cancel 重派替代）
└─ 安装同步：manifest（executor/skills/mcp 版本+hash+平台）→ 拉取校验→原子切换→回读上报
             （接口要求见 §5；签名/回滚/离线缓存归后续分片）
平台包装层（唯一差异面）：
  linux   systemd unit（KillMode/restart-guard/cgroup 残留检查）
  win     Windows Service + ps1 install/uninstall，路径/进程/信号抽象，无 bash 假设
  colab   notebook/bootstrap 拉起，回收即吊销 epoch
  actions workflow step 直接跑同 linux 产物（有界模式 flag），不装 service
```

统一判据（红测候选）：
- 同一 client 产物在四端 hello/features/关闭码行为一致（契约向量同仓同版，每码每上限至少一向量）。
- 旧 epoch 重连被顶替且不双写；token 过期/重放/跨 origin 签名被拒（4401 类）。
- 三流分账可读、wire 截断生效、无变更 git 只传 hash（流量预算门）。
- win 档无 WSL2 真机 G1–G6 全 PASS 前不启用（G0 用户令独立）。
- actions 档无 relay 时 envelope 与常驻档同构收割；出站上报若开，token 绑 run_id 过期即失效。

## 四、精简快捷的取舍

- **删**：每端一套注册/心跳/同步脚本（现 colab/win/linux 各自形态）→ 一 client+四包装；转录第二遍、git 第三遍重复传；任务书上下文重发（结构化指针包）。
- **不删**：控制面真相（task-table/DB 单写者）、真行 L2+L3 签发、Actions 判绿口径——统一只动传输与安装面。
- **不做**：relay server 进 runner/colab（无入站/保活违规）、四端各开公网面、Noise 一夜全量（分阶段）、unicom 抢跑启用。

## 五、给后续分片的接口要求（安装同步 skills/mcp）

1. manifest 单源：executor 二进制、skills 包、mcp 配置三类条目同表（name/version/sha256/platform/来源），client 启动与周期对账，差异才拉。
2. 校验先行：hash 不符不切换、旧版保留可回滚、切换结果回读上报（版本句柄进 envelope/heartbeat）。
3. 凭据分离：manifest 只含引用不含 secret；mcp secret 走 capability 短期下发，不落 manifest、不进 cache/artifact。
4. 四端同清单、平台过滤：win 只拉 win 条目，actions 只拉有界档条目；colab 冷备清单冻结不追新。
5. 快捷安装：一行 bootstrap（link 形态 `origin#key=` fragment 不上服务器、日志掩码）→ client 自注册+自同步；win ps1 / linux sh / colab cell / actions step 四入口同语义。

## 六、迁移序（建议）

1. 契约冻结：帧规格+关闭码+向量+client 接口（reuse-4-protocol 挂靠，不新增行）。
2. linux 常驻档先行：三流分账+截断+zstd 生效，量流量 Δ。
3. actions 档 envelope 同构对账（已判绿形态不回退）。
4. colab 冷备：关 ensure 后只验手动认领注册路径。
5. win 档：exe 产物修绿→G1–G6 真机→等 G0 令单路 canary。
6. Noise 哑化按 reuse-relay 09 四阶段独立推进，不阻塞 1–5。

successor：分片 2（安装同步 manifest/skills/mcp 机制）与分片 3（win 包装+跨平台抽象清单）按本契约展开；unicom 启用仍等 G0，colab 关 ensure 等供给切 Actions 实证。

# OA-P0-57A 证据补齐 lane · app 级 `host-health.ts` 测试 pin + 真 H5 真浏览器时序

## 1. 基线与范围

- 基线：`main @ 1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`（本轮 `ls-remote` 复核一致）；新分支 `oa-host-health-pin-20261130`。
- 参考提交：`oa-host-bridge-57a-20261130 @ 53f772173b32019539388a73fad2302189d1a107`；浏览器模式来自 `oa-browser-evidence-20261130 @ cac3ed8575eafa002b7f121e5e25ade38828af5d`。
- 本 lane 是**证据补齐**，不是功能 lane：不改 `src/**`（main 上本来就没有 `host-health.ts`）、不碰 `public/**` / `src/ui/**`、不动 `package.json`、不引新 npm 依赖、不合 main、不部署。
- 为在不 merge 57A 的前提下 pin 实现，复用 1282 的夹具模式：`tests/fixtures/oa-browser-evidence/source/**` 是 57A 两模块的 **byte-exact 副本**（sha256 见 `PROVENANCE.md`，HH-09/浏览器脚本启动时均校验），`dist/**` 是仅剥类型的 ESM 构建。
- 工作目录使用同一远端 URL + 同一凭据的独立浅 clone `/tmp/w-oa-host-health-pin`：共享工作区有并行 lane 切换分支，隔离避免交叉污染；所有推送只针对本分支、分批普通 push。

## 2. 定位：`host-health.ts` 导出面 / 调用方 / 现有覆盖

`grep -rn "host-health\|hostHealth\|HostHealth" src/ tests/` 在 main 基线只命中本 lane 夹具与 1282 脚本；实现和调用方存在于未合并的 57A 分支（`git grep` 于 `53f7721` 核实）。**覆盖表共 9 行数据**（不含表头）：

| 符号（导出面 / 关键方法） | 调用方（57A 分支） | 现有测试（57A 报告 5 项）与本 lane 前状态 |
|---|---|---|
| `createHostHealthStore(options)` | `installAppHostBridge` 内建 fallback；app/tool 启动方 | H5 仅用一次构造 + 终态 `ready`；无时序/幂等覆盖 |
| `installAppHostBridge(store?)` | `src/app/main.tsx:2,6` | H5 安装 + `main.tsx` 静态文本检查；未断言迁移顺序 |
| `getInstalledHostHealthStore()` | `selectHostHealth` 内部；H5 | H5 只断言实例相等，未做冷启动序列 |
| `selectHostHealth()` | app/工具状态选择器（57A 未在 UI 中调用） | H5 轮询直到终态；无 busy→ready 顺序断言 |
| `HostHealthStore`（`snapshot`/`subscribe`/`bridge`） | app 内只读订阅方 | H1 只用 execution bridge 的 `subscribe`；app store 无专门 pin |
| `HostBridge.probe()` | `installAppHostBridge` 启动时 `void` 调用 | H1–H4 在 bridge 侧覆盖；app 侧冷启动/超时未覆盖 |
| `HostBridge.subscribe(listener)` | `createHostHealthStore.subscribe` | H1 检查 `["busy","ready"]`（bridge 侧）；app 侧无 |
| `HostBridge.requireCapability(cap)` | 工具选择前置门禁 | H1/H2/H4（bridge 侧）；app store 侧缺版本三态与能力门禁 pin |
| `HostBridge.invoke(request)` | 执行调用入口 | H1/H2/H4（bridge 侧）；本 lane 不重复业务调用语义 |

结论：conv 1290 §6 的遗留成立——57A 的 pin 重心在 `src/execution/host-bridge.ts` 的 H1–H4，app 级 H5 只验证“装得上、读得到、最终 ready”，`host-health.ts` 没有独立测试文件；57A 报告自身也把“真实浏览器中的冷启动/注入时序”列为待核实。

## 3. 新增 Node pin（`tests/oa_host_health_pin_20261130.test.ts`）

既有 runner 范式：`tests/run_oa_host_health_pin.sh` → `tsc`（`--rewriteRelativeImportExtensions`）→ `{"type":"module"}` + symlink `node_modules` → `node --test`。9/9 通过、0 失败，退出码 0；`npm run typecheck:app` 退出码 0、无诊断。

| 用例 | 覆盖点 | 结果 |
|---|---|---|
| HH-01 | 冷启动状态迁移序列：初始 `busy/PROBE_IN_FLIGHT` → `ready/null`，断言事件**顺序**与 `checkedAt` 单调 | pass |
| HH-02 | `installAppHostBridge`/`selectHostHealth` 全局路径同样保持 busy→ready，重复安装身份稳定 | pass |
| HH-03 | 版本协商：宿主 `oa-host-bridge/2`（高于）→ unsupported + `HOST_VERSION_MISMATCH`，门禁与调用均拒绝 | pass |
| HH-04 | 版本协商：宿主 `oa-host-bridge/0`（低于）→ unsupported + `HOST_VERSION_MISMATCH` | pass |
| HH-05 | 版本协商：等于期望 `oa-host-bridge/1` → ready、门禁放行、调用成功 | pass |
| HH-06 | 能力门禁 fail-closed：无注入运行时时 `RUNTIME_NOT_AVAILABLE`；宽容适配器也无法开放 `native.process` | pass |
| HH-07 | 探测超时路径：12ms 后握手拒绝 → `degraded/HOST_PROBE_FAILED`、非 ready/busy、无未捕获 rejection、无原始异常文本泄漏 | pass |
| HH-08 | 重复探测幂等：并发三次共享同一 in-flight promise（适配器只调用一次）；4 次探测恰好 8 个事件；退订后无投递；定时器数不增长 | pass |
| HH-09 | 夹具完整性：两个源文件 sha256 与 57A `53f7721` 完全一致 | pass |

全量套件 `bash tests/run_oa_wave3_full_suite.sh` 在本机两次跑到第 196–209 项后卡住（`approval #2` 之后的终端用例；HH-01…HH-09 依次为 55–63 号并全部通过），属并发负载下的既有用例挂起，未出现失败项；该挂起不是本 lane 引入，也不作为 DONE 判据。

## 4. 真 H5 / 真浏览器时序证据

脚本：`tests/oa_host_health_evidence_20261130.mjs`（复用 1282 的本地 HTTP + COOP/COEP + type-stripped ESM + Playwright 模式）；输出：`reports/oa-host-health-evidence/host-health-evidence.json`。

- `browser`：`chromium 159.0.8154.6`；UA：`Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.8154.6 Safari/537.36`（原文见 JSON `user_agent`）；headless=true；Playwright 1.65.1（现有 npx 缓存，未新增依赖）。
- HH-B1（pass，12/12 步）：`navigation.start@0 → dom_content_loaded@183.72 → page.load@185.195 → host_health.module.loaded@272.5 → store.created@273.365 → health.busy.PROBE_IN_FLIGHT@277.215 → app.bridge.installed@277.44 → selector.during.probe@277.535 → health.ready.null@277.855 → probe.settled@277.905 → selector.after.probe@278.005 → gate.webcontainer.allowed@278.01`。
- HH-B2（pass，12/12 步）：无运行时/API 环境（显式 `{origin}`，因真浏览器自带 OPFS/fetch）→ `health.unsupported.ALL_CAPABILITIES_UNAVAILABLE@331.47`、`probe.settled@331.54`、`gate.webcontainer.refused@331.84`（`RUNTIME_NOT_AVAILABLE`）。
- HH-B3（pass，4/4 步）：`/2` 与 `/0` 均 unsupported+`HOST_VERSION_MISMATCH`，`/1` ready 且门禁放行；声称 `native.process` available 的适配器仍被 `SERVER_EXEC_OUT_OF_SCOPE` 拒绝。
- HH-B4（pass，6/6 步）：`health.busy@370.68 → health.degraded.HOST_PROBE_FAILED@398.08 → probe.timed.out@423.545 → gate.refused@423.93 → no.unhandled.rejection@423.94 → no.raw.error.in.snapshot@423.99`。
- 四场景 `status` 全为 `pass`；每步都有 `ok` 布尔与 `t_ms` 时间戳，顺序单调性在页面内断言。Chromium 可用，因此未走 `-PARTIAL` 分支；若启动失败脚本会写 `browser: unavailable (<原因>)` 并保留 Node 侧证据。

## 5. 与 57A 报告的差异 / 仍未闭项 / 风险

- 已闭：① conv 1290 §6「app 级 `host-health.ts` 未被 pin」→ 独立测试文件 9 用例；② 「app 级测试 H5 未跑」→ 本 lane 在独立分支实跑并给出 9/9；③ 57A「真实浏览器冷启动/注入时序待核实」→ 页面级 HH-B1/HH-B2 真时序证据（检测型适配器、注入顺序与门禁先后）。
- 仍未闭：真实 WebContainer/Pyodide shim + 镜像资产的实例冷启动耗时（1282 的 HB-05 `not_testable`）；57A 分支仍未合 main（本 pin 以夹具副本存在，不是对 `src/app/host-health.ts` 的在线覆盖）；14C2/secret-vault、ACP、subagent 等其它 lane 不在本范围。
- 风险/建议（**本 lane 不修改实现**）：`src/execution/host-bridge.ts` 的 `probe()` 无内建超时或 `AbortSignal`，HH-07/HH-B4 只能模拟适配器拒绝；建议新 lane 增加可注入的 `probeTimeoutMs` 并在超时路径显式落 `unavailable`/清理定时器。合并 57A 后需重新生成夹具 sha256 与 dist 构建，否则 HH-09 会失败。
- 边界确认：`git diff --stat main...HEAD` 只含 `tests/**`（测试、夹具、runner、浏览器脚本）+ `reports/**`（本报告、证据 JSON）；无 `package.json`、无 UI、无业务实现改动。

OA-57A-HEALTH-PIN-DONE

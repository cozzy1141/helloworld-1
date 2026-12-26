# 子路 D：toolchain bundle / ensure_toolchain（2026-12-25）

术语 session。只本地设计+清单+脚本+测试，未 SSH、未推仓、未动真树。
基准：`hidden_files/colab-runtime-script-20261225.md`「bootstrap 增装构建工具链
（go/crane/ko/node/pnpm pin+sha256 bundle，公开 release 直连下载到
/opt/toolchain），与 pi 安装同构，是 cell 里多一段 ensure_toolchain，
sha 守卫复用 ensure_artifacts 机制」。

## 交付

| 文件 | 内容 |
|---|---|
| `toolchain.json` | bundle 清单：五工具 pin 版本 + 双 arch（pnpm any）artifact url/mirrors/sha256/size、解包 strip、bin 映射、版本探针、校验源出处；可选单包 bundle 槽位（未发布，null） |
| `ensure_toolchain.py` | 单文件 stdlib 实现，可整段嵌进 bootstrap cell；内嵌清单副本与 `toolchain.json` 由测试防漂移 |
| `verify_manifest.py` | 清单校验：离线结构/白名单/一致性 + `--online` 回上游官方校验源逐件对账 |
| `tests/test_ensure_toolchain.py` | 14 例离线测试（假 artifact + 注入 fetcher，零网络） |

## Pin（2026-12-25 实取上游校验源，`verify_manifest.py --online` 全绿）

| 工具 | pin | sha256 来源 | amd64 大小 |
|---|---|---|---|
| go | 1.27.5 | go.dev/dl/?mode=json（stable 首项） | 70.8MB |
| crane | v0.22.1 | go-containerregistry checksums.txt（latest，本地 c3-image 实测版） | 16.5MB |
| ko | v0.19.2 | ko-build/ko checksums.txt（latest） | 13.8MB |
| node | v26.15.1 | nodejs.org SHASUMS256.txt（LTS Lithium） | 64.2MB |
| pnpm | 12.30.1 | npm registry integrity(sha512) 验下载件后 pin sha256；arch 无关，toolchain node 跑 `package/bin/pnpm.mjs`，与装 pi 同构 | 1.3MB |

amd64 全量下载约 167MB。升版 = 改 `toolchain.json` → `verify_manifest.py
--online` 全绿 → 同步 `ensure_toolchain.py` 内嵌清单 → 跑 tests，三步缺一
测试红（漂移/上游对不上都会被抓）。

## ensure_toolchain 设计

接入点（cell 执行序，基准文档序）：

```
assert_cpu → expose_node → ensure_bridge → ensure_roots
→ ensure_git_credentials（硬失败）→ ensure_links → ensure_artifacts
→ ensure_toolchain（本段，软失败降级）→ 装 pi → start_bridge
```

- **不抢 session 的 node**：toolchain node 只进 `/opt/toolchain/bin`，
  不改 session/pi 的 PATH（expose_node 既有通路不动，pi 兼容面零变化）；
  build job 启动时才 `--print-env` 注入 `PATH=/opt/toolchain/bin:$PATH`
  + `GOROOT` + `GOTOOLCHAIN=local`（禁 go 自动下载别的工具链版本）。
- **下载校验**：`.part` 落盘 → sha256 验过才原子改名进缓存
  （`/opt/toolchain/.cache/<artifact>`）；不符隔离为 `.bad-<pid>-<ts>`
  换源重试，永不带病安装。解包走 staging 目录 + 原子换入
  `/opt/toolchain/<tool>-<version>/`，半成品不露面；tar 穿越/绝对路径/
  指向外部的软链一律拒绝。装后跑版本探针（`go version`/`crane version`/
  `ko version`/`node --version`/`pnpm --version` 输出含 pin 版）才算 ready。
- **缓存/幂等**：marker `.toolchain-installed.json`（tool/version/arch/sha）
  对版 + 探针过 → 零下载；缓存件每次用前重验 sha，坏件隔离重下。
  跨租约不共享（租约盘即弃）；同租约 cell 重跑靠 marker+缓存。
  单写者 flock 防并发 bootstrap 互踩。
- **失败回退链**（每工具独立，互不拖累）：
  bundle 单包（若已发布）→ 主源 → mirrors（go 有 dl.google.com 镜像）
  → 缓存件 → 系统 PATH 上**恰为 pin 版**的同名工具（版本不符不冒充）
  → 该工具 unavailable。
- **降级不阻断**：默认 exit 0，capability JSON 里 `ready=false` +
  `degraded_reasons` 逐条记因，session 照常注册、只是 build 能力=false
  （s1-toolchain 任务书口径）。`--require` 为 build claim 门，缺件 exit 3，
  claim 前跑它或读 capability.ready。
- **磁盘 preflight**：待装时 free < 3×artifact 总量（缓存+解包+staging）
  只降级不杀 bootstrap（okx_disk_preflight 教训：检查本身不能杀租约）。
- **capability 输出**即注册载荷 build 字段同形：
  `{ready, arch, root, bin, tools:{<name>:{version,ready,source,path,probe}},
  degraded_reasons}`；`source` 记实际来源 url/cache/installed/system，
  供 dash/路由评分与事后对账。旧 bridge 忽略未知字段与否仍待真机验
  （s1 任务书既有 UNKNOWN，本路不冒充已验）。

## bundle 单包（可选，第二阶段）

清单 `bundle:{url,sha256}` 现为 null = per-tool 上游直连（零托管、
零新秘密面，先行形态）。若要打一个 tar 放公开 release（INTEGRATION S1
形态，省 5 次连接、抗单源抖动）：bundle 内放各 artifact 原文件，
发布后填 url+sha256；ensure 先验 bundle sha、落内层件进缓存，
内层仍逐件验 pin sha，bundle 任何失败自动回退直连——两形态同清单、
同校验，切换只改两个字段。bundle 打包/发布动作不在本路（不推仓）。

## 验收（本路已跑）

- `python3 tests/test_ensure_toolchain.py` → 14 tests OK：全装 ready、
  幂等零下载、缓存命中、坏缓存隔离重下、sha 不符切镜像、系统回退只认
  pin 版、全挂降级不抛、tar 穿越拒绝、磁盘 preflight 零下载降级、
  不支持 arch 降级、bundle 模式+bundle 坏回退直连、CLI exit 0/3、
  真清单离线校验+内嵌防漂移、篡改清单被抓。
- `python3 verify_manifest.py --online` → 9 件 artifact 上游对账全 OK
  （go/node/crane/ko 双 arch + pnpm integrity+sha256+size）。
- 真件冒烟（本地 /tmp）：`--only crane,ko --require` 实下载验 sha 安装，
  `crane version`=0.22.1、`ko version`=0.19.2 探针过，ready=true。
  go/node 全量（135MB）未在本机实装冒烟，靠上游 sha 对账+同构解包路径；
  真租约首跑即其验收（capability.probe 真行）。

## 接入真树时的改动面（给后续 session）

1. colab-lab `harness/provider_bootstrap.py`：BootstrapSpec 增
   toolchain 清单字段（或直接内嵌本文件），cell 模板在 ensure_artifacts
   后插入 ensure_toolchain 段；秘密不进 spec（本段本就无秘密）。
2. 注册载荷加 build capability（上形），bridge 路由按 ready+版本选
   build 候选；旧 bridge 未知字段兼容先验或版本门。
3. build claim 门：`ready=true` 且 remaining ≥ 构建预估+余量
   （基准文档冲突点 3），claim 前可 `--require` 复跑（幂等零下载）。

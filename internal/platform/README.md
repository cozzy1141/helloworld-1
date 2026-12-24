# internal/platform — 平台抽象层规格

## 目的与边界

bridge 要在 Linux（控制面/租约）、Windows（unicom-win 常驻）、macOS 上以同一
代码库运行。此前平台差异散落在各包：`runtime.GOOS` 分支（credgate、remotepath、
selfuninstall、sched…）、`syscall.SIG*` 直用（dash、sched/reap、server）、
硬编码 shell（server/command_windows.go、selfuninstall 的 powershell）、
`internal/procutil` 的 unix/windows 双实现。本包把这些收敛为一个统一接口，
**平台差异只允许出现在三个 build-tag 文件里**，调用方不再写 OS 分支。

非目标：不改 capability/routing/serve 的逻辑（另行迁移）；不做远程执行端的
平台描述（那是 pathmap/client 的事，本包只描述**本进程**所在平台）；
不提权、不安装服务（Install/Uninstall 待真需求出现再加，避免骨架先行膨胀）。

## 接口

入口 `platform.Current() Platform`，编译期由 build tag 选定实现，运行时无分支。

| 能力 | API | 契约 |
|---|---|---|
| OS/arch/环境 | `Info() Info{OS, Arch, Env}`；`NormalizeOS/NormalizeArch` | 取值同 `runtime.GOOS/GOARCH`；外部写法（win32/x86_64/aarch64…）归一化，识别不了返回 `unknown`，绝不猜测。`Env`: native/container/wsl（WSL 仅 Linux 侧；WSL 内跑容器按 wsl 报） |
| Shell | `Shell() Shell`、`PowerShell() (Shell,error)`；`Shell.Args(script)` / `Shell.Command(script)` | 默认 shell：Unix 固定 `sh -c`（不用 `$SHELL`，语义可预期）、Windows `cmd.exe /d /s /c`；PowerShell 仅 Windows。script 原样作单个参数，调用方不得自行拼命令行 |
| 路径 | `Paths() Paths{Home,Config,Cache,Data,Temp,ExecutableSuffix,PathListSeparator}`；`Paths.ExecutableName` | 均为绝对路径；Home/Temp 必非空，Config/Cache/Data 无法确定时为空（禁止回退相对路径）；目录不保证存在。Data: Linux `$XDG_DATA_HOME` 或 `~/.local/share`，macOS `~/Library/Application Support`，Windows `%LOCALAPPDATA%` |
| 进程 | `Process() ProcessManager{ApplyChildAttrs, Signal, Alive, IsTerminal}` | 语义对齐 `internal/procutil`（Unix 进程组、Linux 另加 Pdeathsig、darwin 无 Pdeathsig 须靠 group 回收；Windows 新进程组+taskkill /T，Job Object 待迁移合并）：`ApplyChildAttrs` 在 Start 前调用、interactive 不新开进程组；`Signal(pid,sig,group)` group=整组/整树，`pid<=1` 一律报错；`Alive` 仅探活（pid 可复用，非安全判断） |
| 信号 | `Signal` 枚举（Term/Int/Kill/Hup/Quit/Usr1/Usr2）、`Signal.OS()`、`Notify(ch) stop` | Term/Int/Kill 三平台可用（Windows: SIGTERM/SIGINT 由 procutil 映射为终止/控制台事件）；Hup/Quit/Usr1/Usr2 仅 Unix，Windows 返回 `ErrUnsupportedSignal`。`Notify` 注册 Int+Term（Unix 另加 Hup） |
| 服务管理 | `Service() ServiceManager{Kind,Available,Status,Start,Stop,Restart}` | 后端：Linux `systemctl --user`（systemd）、macOS `launchctl` gui 域（launchd）、Windows `sc.exe`（windows-service）。name 为平台原生名，本层不翻译；`Available()=false`（如无 systemd 的容器）时操作返回 `ErrUnsupported` 供降级；尊重 ctx；不自行提权，权限错误原文透传 |

错误语义：`ErrUnsupported` / `ErrUnsupportedSignal` 用 `errors.Is` 判断并降级，
不得当致命错误重试；其余错误带命令与输出原文便于诊断。

## 文件布局

- `platform.go` — 通用类型、接口、归一化、信号映射、进程语义（委托 procutil）
- `platform_linux.go` / `platform_darwin.go` / `platform_windows.go` —
  build-tag 隔离实现：环境探测、默认 shell、Data 目录、Unix 专有信号、服务后端
- `platform_test.go` — 契约测试（无 build tag，三平台同跑，只断言上表语义）

新增平台 = 新增一个 `platform_<goos>.go` 实现同一组内部函数
（`detectEnvKind/defaultShell/powerShell/dataDir/unixSignal/newServiceManager/applyChildAttrs/signalProcess/alive`
+ `executableSuffix` 常量），通用层与调用方零改动。

## 存量迁移表（后续 lane 逐项收编，本包不预先改调用方）

1. `internal/procutil` — 现为 `!windows` 实现且用 Linux 专有 `Pdeathsig`，**darwin 下无法编译**（本轮交叉编译实证）；改为委托 `platform.Process()`（Windows Job Object 一并并入 platform_windows.go）后只剩一份实现。新代码只用 platform。
2. `internal/server/command_{unix,windows}.go` — shell 构造迁 `Shell()`（.cmd 包装解析是 server 业务，留在 server）。
3. `credgate` / `credtools/install` / `remotepath` / `selfuninstall` 的 `runtime.GOOS` 分支 — 迁 `Info()`/`Paths()`。
4. `dash/procs.go`、`sched/reap.go`、`server/orphan.go` 的 `syscall.SIG*` — 迁 `Signal` 枚举。
5. `sched/customagents.go` 的 GOOS-GOARCH 拼接与 x86_64/aarch64 映射 — 迁 `Info()`+`Normalize*`。
6. `server/executor_telemetry.go` 的 OS 上报 — 迁 `Info()`（含 Env，新增字段需协议侧确认）。

迁移纪律：每处迁移以契约测试 + 原包测试双绿为准；迁移完成前新代码禁止新增
`runtime.GOOS` 分支（评审拦截），存量不强行一次性改完。

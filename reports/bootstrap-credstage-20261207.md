# bootstrap 自带 gitcred staging 根治（fix/bootstrap-credstage-20261207）

状态：DONE（实现+确定性测试+双侧全量对账完成；分支-only，main 未写）

- 显式远端：https://github.com/stickland1101/colab-lab.git（唯一显式远端，未从任何租约文件推断）
- 分支：`fix/bootstrap-credstage-20261207`，基于题面基线 main @`aad9398c`；开工回读远端 main 头并登记漂移：当前 main=`647e54a0`，漂移不硬闯，双侧对账以当前 main 为基线
- 分支提交链：`76c7710` 骨架 → `ad7c147` colab 租约 bootstrap 自带 staging → `ebae84e` generic kernel-blocking 嵌入同一片段（opt-in）→ `c70ede8` 确定性测试
- 凭据值零输出：不进本报告/日志/提交/渲染产物；只记录路径、mode、字节数、rc

## Seg1 Gate0 + 断点核对

- Gate0：`mkdir -p ~/.config/git`；`install -m 600 /work/credstage/.git-credentials ~/.config/git/credentials`（另落 `~/.git-credentials`，均 mode=600 size=397，值未读取/未输出）；`git config --global credential.helper=store`（回读 `store`）；`GIT_TERMINAL_PROMPT=0 git ls-remote <显式远端> refs/heads/fix/bootstrap-credstage-20261207 refs/heads/main HEAD` → **rc=0**（分支头 `ebae84e`、main `647e54a0` 回读一致）
- 断点核对（多次租约迁移后）：远端分支头始终 `ebae84e`，实现（`harness/colab_templates.py` 片段 + `harness/provider_bootstrap.py` opt-in） intact；测试文件在断点后补写提交为 `c70ede8`
- 本租约初始无 `/work/credstage`（复现题面背景：新租约不自带 staging），sync push 后到才完成 Gate0——正是本文要根治的竞态

## Seg1 现行 staging 链梳理与注入点

现行链：relay sync push（控制面 `executor_lease._sync_git_credentials` 经 execute_code 写 `/work/gitcred-stage/.git-credentials`，或 workspace 桥把 `/work/credstage` 推到执行端）→ lane Gate0 手工 `mkdir -p ~/.config/git && cp /work/credstage/.git-credentials ~/.config/git/credentials && chmod 600 && credential.helper=store && ls-remote rc=0`。新租约上 sync push 晚于 lane Gate0，导致 Gate0 反复 BLOCKED，靠人工 sync push 补投。

候选注入点评估：① bootstrap 载荷（租约初始化脚本，`colab_templates._BOOTSTRAP_TEMPLATE` 经 `executor_lease.build_bootstrap` 渲染后跑在执行端）——**入选**，bootstrap 在 lane 之前执行、可读 staging 落点、失败可立即明确报错；② relay 注册回包——舍弃，回包契约不应携带 git 凭据，会扩大秘密面；③ 租约初始化脚本之外的控制面补推——即现行 sync push，保留作为 staging 来源，不作为修复点。

## Seg2 实现与安全边界

实现（一份片段，两处嵌入，不漂移）：

- `harness/colab_templates.py` 新增 `_GIT_CRED_STAGE_TEMPLATE`，拼接进 `_BOOTSTRAP_TEMPLATE`（colab 租约 bootstrap 载荷），在 `ensure_roots()` 后调用 `ensure_git_credentials()`，打印 `__BRIDGE_GITCRED__ {json}`，异常走 `fail()` 明确退出非零
- `harness/provider_bootstrap.py` 的 `render_kernel_blocking` 原样嵌入同一片段；`BootstrapSpec.git_cred_stage_roots`（默认 `()` = 关闭，resident provider 行为不变），配置后渲染期覆盖 `GIT_CRED_STAGE_ROOTS`，bootstrap 内 staging 缺失时 `SystemExit(1)` 明确报错
- 片段行为：`mkdir -p ~/.config/git`（租约 HOME 可为 /tmp 且目录可能不存在）→ 按标准文件名（`.git-credentials` / `.config/git/credentials` / `credentials`）在 staging 根（`/work/credstage`、`/work/gitcred-stage`，均为既有安全通道落点）查找第一个命中 → `shutil.copyfile` 到 `~/.config/git/credentials` 并 `chmod 0600` → `git config --global credential.helper store` → `GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/colab-lab.git HEAD`（显式远端），返回/打印仅含 `src/dst/mode/bytes/ls_remote_rc`；任一候选都缺失时抛 `RuntimeError("gitcred staging missing...")`，bootstrap 明确失败不静默放行

安全边界：

- 凭据值永不进入：返回值、`__BRIDGE_GITCRED__` 日志行、报告、git 提交、镜像层、渲染产物；ls-remote 的 stdout/stderr 一律不上抛，只记录 rc
- 凭据来源只走既有安全通道的 staging 落点（relay sync push 目标 `/work/gitcred-stage`、lane 既往 staging 区 `/work/credstage`），不从租约文件推断远端，远端硬编码为显式常量
- 落位文件 0600；`credential.helper=store` 只写路径，不写值；测试用哨兵值断言序列化结果不含凭据
- 网关凭据未触碰；未改任何网关/控制面配置

## Seg3 测试证据

定向测试（`tests/test_bootstrap_credstage.py`，9 tests，全绿，`python3 -m pytest tests/test_bootstrap_credstage.py -q` → `9 passed`，rc=0）：

1. 假 staging 目录注入（哨兵凭据）→ 凭据落位 `~/.config/git/credentials`、mode=0600、字节数一致，`ls-remote` 以显式远端 + `GIT_TERMINAL_PROMPT=0` 调用且 rc 记入返回值；返回值序列化不含哨兵值；标准路径三变体（`.git-credentials` / `.config/git/credentials` / `credentials`）均命中
2. staging 缺失 → `RuntimeError("gitcred staging missing...")` 明确失败，且不落位凭据文件、不跑 ls-remote
3. HOME 指向无 `.config/git` 的临时目录（模拟 HOME=/tmp）→ 自动 `mkdir -p` 成功、落位 0600、rc=0
4. 渲染层：colab 租约 bootstrap 与 kernel-blocking 各内嵌片段恰一份、可编译、含 `__BRIDGE_GITCRED__` marker；generic 默认 `GIT_CRED_STAGE_ROOTS = []`（关闭），配置 roots 后开启

双侧全量对账（detached 跑、轮询日志，基线=当前 main `647e54a0`，对侧=分支 `c70ede8`）：

- main 侧：`python3 -m pytest tests -q` → **rc=1**，`25 failed, 1382 passed, 8 skipped in 901.15s`
- 分支侧：→ **rc=1**，`25 failed, 1387 passed, 8 skipped in 907.23s`
- 失败集逐行 diff：**对称差 = 0**（`diff` 无输出）；分支新增测试文件 0 失败
- 红项分类：25 项全部为 script-error `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`（本租约缺该可选模块），双侧同源、main 基线自带，与本改动无关；无 test-failure 新增

## Seg4 新租约预期行为、人工 sync push 退役说明、回滚

- 新租约预期行为：bootstrap 载荷在执行端启动后即完成 staging——`mkdir -p ~/.config/git`、从既有通道落点（`/work/credstage` 或 sync push 目标 `/work/gitcred-stage`）复制凭据到 `~/.config/git/credentials`（0600）、`credential.helper=store`、`ls-remote` 显式远端自证（日志只记 rc）。lane Gate0 届时只需复核落位与 rc，无需等待/手工触发 sync push；若 staging 完全缺失，bootstrap 当场明确失败（非零退出 + `__BRIDGE_ERROR__ gitcred staging failed`），不再把 BLOCKED 延后到 lane
- 人工 sync push 退役说明：合入后，sync push 仍保留为 staging 的**来源通道**（控制面→执行端投递），但不再需要人工补投来救 Gate0——bootstrap 自己完成落位与自证；人工“为救 Gate0 而手工 sync push”的操作可退役
- 回滚法： revert 本分支提交即可（片段为独立常量，colab 模板与 kernel-blocking 渲染各一处拼接点）；generic 路径默认关闭，回滚不影响 resident provider。不改 main、不部署、不改网关凭据
- 完成判定：远端分支含全部提交（`32da599`+报告终稿）、失败集与基线一致（对称差 0）、测试证据在案、文末 marker

BOOTSTRAP-CREDSTAGE-DONE

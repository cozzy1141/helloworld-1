# bootstrap artifact sha 失配硬失败守卫（fix/bootstrap-sha-hardfail-20261207）

## Seg0（接续Gate0证据 + 接续盘点）

- Gate0 已完成：`~/.config/git` 建目录、从 `/work/credstage/.git-credentials` 复制凭据到 `~/.config/git/credentials` 并 chmod 600、配置 `credential.helper store`（凭据值未输出）。
- Gate0 实测：`GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/colab-lab.git main refs/heads/fix/bootstrap-sha-hardfail-20261207` rc=0。
- Gate0 头：`main=dc74195cdfed473781b60b1f895a13bd3025b001`（与任务前提一致，无漂移）；`branch=417fd4312d4cd2c5089ce6d8b4a82276dee9e762`（与续接前提一致）；远端显式指定，未读租约文件。
- 接续工作区：`/work/colab-lab/wt-sha-hardfail-20261207` 已从分支头 `417fd43` 隔离重建；`git status --short --branch` 干净；未触碰 main 树。以下旧稿中的 `aad9398c` 基线记录已被本段 Gate0 实测值取代。
- T1 初盘：分支头 `417fd43 fix(bootstrap): artifact sha mismatch/missing hard-fail guard` 已推送，改动面 `harness/artifacts-colab.json`、`harness/colab_templates.py`、`harness/provider_bootstrap.py`（+128/-12）。
- T1 初盘：报告残稿见 `62532a1`（skeleton seg0）与本文件旧稿，文末仍为 `BOOTSTRAP-SHA-HARDFAIL-PARTIAL`；尚未定稿。
- T1 初盘缺口：确定性 sha 失配/一致/pin 漂移测试、测试文件先行 checkpoint、双侧 rc/对称差对账、trial merge、定稿报告与完成 marker 均待本轮补齐。
- 纪律保持：仅写接续分支；不合 main、不部署、不重启控制器/推 kernel、不做 Kaggle/魔搭写操作、不打印任何密钥或 token 明文。

- 分支：`fix/bootstrap-sha-hardfail-20261207`，base = main `@aad9398c`（开工回读 `git ls-remote` 远端 main 头 = `aad9398c76d533cfe4dbb7fe60bfff38a0cc7933`，一致）。
- 远端（显式）：`https://github.com/stickland1101/colab-lab.git`（未从租约文件推断）。
- Gate0：`mkdir -p ~/.config/git` + 凭据从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`（0600，值不输出）；`git ls-remote <远端> refs/heads/main` rc=0 自证；骨架提交先推。
- 背景：2026-12-06 pin 非原子窗口事故 —— bootstrap 下载 artifact sha 校验失败被静默跳过（`required=false`），新鲜租约缺适配器导致 initialize 全灭。根治：sha 失配必须硬失败。
- 工作区说明：本 lane 使用独立 worktree `/work/colab-lab/wt-sha-hardfail-20261207`（共享 checkout `/work/colab-lab/repo` 多 lane 并发，避免互相切分支）。

## 1. 现状（失配行为梳理）

（实现后回填证据）

## 2. 改动点

（实现后回填）

## 3. 测试证据

（测试后回填）

## 4. 合入后新租约 bootstrap 预期行为变化与回滚法

（定稿回填）

BOOTSTRAP-SHA-HARDFAIL-PARTIAL

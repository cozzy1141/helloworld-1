# bootstrap artifact sha 失配硬失败守卫（fix/bootstrap-sha-hardfail-20261207）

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

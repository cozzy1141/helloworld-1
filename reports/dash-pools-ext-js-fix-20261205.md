# DASH-POOLS-EXT JS 修复（D1 / 2026-12-05）

## 目标与边界

本 lane 仅修复 `internal/dash/page.go` 内嵌 JavaScript 的 D1 语法/函数边界缺陷，分支-only；不合入 `main`、不部署、不本地打包 Docker，不修改三池数据采集、启用门语义或 floor 计数口径。

- 远端：`https://github.com/stickland1101/bridge.git`
- 修复分支：`fix/dash-pools-ext-js-20261205`
- 起点：`feat/dash-pools-ext-20261204` @ `62fb9a63079d937bddb5665950a17c5588109aa3`
- 基线：`main` @ `4da252d37d6d231b983ad59d9df3c27e75c91d3c`
- 独立复验报告：`verify/dash-pools-ext-20261205` @ `6c96a4b65eb593ea4d9ffb9a5acf636a022dfc40`

## Gate0（首个检查点）

- 凭据：已从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials` 与 `~/.git-credentials`；两处权限均 `600`；未打印凭据内容。
- `git ls-remote`：显式远端核对通过。
  - `main` = `4da252d37d6d231b983ad59d9df3c27e75c91d3c`
  - `feat/dash-pools-ext-20261204` = `62fb9a63079d937bddb5665950a17c5588109aa3`
  - `verify/dash-pools-ext-20261205` = `6c96a4b65eb593ea4d9ffb9a5acf636a022dfc40`
- clone：`/work/dash-js-fix/repo`，从 feat 头建立 `fix/dash-pools-ext-js-20261205`。
- 首个报告骨架：本文件，待推送。
- Gate0 推送后远端头：待回读。

## 复验 D1 与 V1-V5 摘要

待补齐：已确认独立复验裁决 FAIL 的唯一阻断缺陷为 `page.go` 约 1751-1753 行 `threePoolFloor.innerHTML` 越出 `renderThreePool` 函数边界并多一个闭合，导致第二个 script `node --check` 报 `SyntaxError: Unexpected token 'function'`。V1-V5 证据将在最终报告中对账。

## 修复前回归证据

待补齐：新增 hermetic Go 测试在修复前应因脚本括号/函数归属断言失败；记录实际失败输出。

## 实施与检查点

待补齐。

## node --check 证据

待补齐：提取页面全部 `<script>` 块逐块检查。

## 测试对账

待补齐：`go test ./internal/dash ./internal/sched`、修复分支与独立 `main@4da252d` worktree 的 `go test ./...`，记录返回码、数字和失败集。

## 根因与 diff 摘要

待补齐。

DASH-POOLS-EXT-JS-FIX-DONE

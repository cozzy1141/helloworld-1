# OA beta 合并：beta preflight 复核报告（2026-12-18）

- marker：`MERGE-OA-PREFLIGHT-REPORT-DONE`
- lane 分支：`fix/merge-oa-preflight-report-20261218`
- 会话目录：`/tmp/lane-moa-2303/`
- 隔离 clone：`/tmp/lane-moa-2303/one-agent`
- 源支：`fix/one-agent-beta-preflight-recheck-20261218` @ `bb2aadd`（纯报告）
- 目标：`beta`（**不提升 `main`，不部署**）

## 0. Gate0

**PASS**：hostname=`44dbc3604083`；12 位 hex 本身不作为沙箱证据，以下为正面核验：

- `/work` 真实存在；`df -h /work` 可用 **107G**（≥20G）。
- `/work/one-agent` 是 git 仓（`git rev-parse --show-toplevel` → `/work/one-agent`）。
- remote：`origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`。
- `insteadOf` 原文（global）：
  `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`
- `credential.helper` = `!cred-git-helper`。
- 隔离 clone 成功，未匿名直连 GitHub 私仓。

## 1. 远端头（merge 前）

`git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/one-agent-beta-preflight-recheck-20261218`
（2026-12-18T15:25:51Z）：

```text
1b192d49fdba9f41b772f78020a10007ff047bda	refs/heads/beta
bb2aaddd1dcd63da663527ee5aa06545a9a7334a	refs/heads/fix/one-agent-beta-preflight-recheck-20261218
666b198c2d2197ab50b5240587656652a3708f05	refs/heads/main
```

- beta = `1b192d4`，main = `666b198`，源支 = `bb2aadd`。
- `git merge-base --is-ancestor origin/main origin/beta` → rc 0（main 是 beta 祖先）。
- 源支以 beta 为祖先（源支历史含 `1b192d4`）。

## 2. 合并

```console
$ git checkout -B beta origin/beta
$ git merge --no-ff origin/fix/one-agent-beta-preflight-recheck-20261218 \
    -m "merge: OA beta preflight recheck report - fix/one-agent-beta-preflight-recheck-20261218 @ bb2aadd into beta"
Merge made by the 'ort' strategy.
 .../report.md                                      | 143 +++++++++++++++++++++
 1 file changed, 143 insertions(+)
 create mode 100644 reports/one-agent-beta-preflight-recheck-20261218/report.md
```

- **无冲突**（源支只新增报告文件）；若冲突则按指令跳过报告——未触发。
- beta 新头：`e158376f8538e55df7c85e4b5a76ccac1ad6c445`
  （`merge: OA beta preflight recheck report ... into beta`）。
- 源支祖先核验：`git merge-base --is-ancestor origin/fix/one-agent-beta-preflight-recheck-20261218 HEAD` → rc 0（**YES**）。

## 3. 合并后祖先与无提升

```console
main ancestor of new beta: YES
beta-only=75 main-only=0
```

- `origin/main` 仍是新 beta 的祖先，main-only=0。
- 未 push `main`，未部署，未提升。

## 4. 冒烟（HTTP 真启动入口 + bundle 200 原文）

模块：`public/` 静态入口。live 入口 `public/index.html:42` →
`<script type="module" crossorigin src="/assets/wave3-app-DqWKKpuX.js"></script>`。

```console
$ python3 -m http.server 2303 --bind 127.0.0.1 --directory public
Serving HTTP on 127.0.0.1 port 2303 (http://127.0.0.1:2303/) ...
$ curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' http://127.0.0.1:2303<path>
/ -> HTTP 200 bytes=3249
/assets/wave3-app-DqWKKpuX.js -> HTTP 200 bytes=6726971
/favicon.1e6bda1f.ico -> HTTP 200 bytes=139538
```

服务端 access log（原文）：

```text
127.0.0.1 - - [18/Dec/2026 15:25:32] "GET / HTTP/1.1" 200 -
127.0.0.1 - - [18/Dec/2026 15:25:32] "GET /assets/wave3-app-DqWKKpuX.js HTTP/1.1" 200 -
127.0.0.1 - - [18/Dec/2026 15:25:32] "GET /favicon.1e6bda1f.ico HTTP/1.1" 200 -
```

冒烟后已停止服务。

## 5. 测试

纯报告合并，未改产品代码；无“先失败后绿”证据（不适用）。源支报告已附全量
693（692 pass / 0 fail / 1 skipped）证据；本 lane 未重复跑（隔离 clone 未安装依赖）。

## 6. 源支删除

按最终约束“禁删分支”，**未执行删除**，因此无 403 事件可记，也未重试。

## 7. 推送

单次 push（本报告支 + beta）：

```console
$ git push origin \
    refs/heads/fix/merge-oa-preflight-report-20261218:refs/heads/fix/merge-oa-preflight-report-20261218 \
    refs/heads/beta:refs/heads/beta
```

## 8. 新问题

**无。**

## 9. 结论

**DONE**：beta `1b192d4` → `e158376`（源支 `bb2aadd` 为新 beta 祖先），HTTP 入口与
live bundle 均 200；`main` 未动，未部署。

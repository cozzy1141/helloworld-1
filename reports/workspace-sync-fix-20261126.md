# 新租约工作区同步修复（2026-11-26）

分支：`colab-lab-workspace-sync-fix-20261126`（从 `main` / `2244b3c` 切出）。
**只改了工作区同步链路**；rotation / drain / rescue 相关代码一行未动。

## 问题与改法

已确认的两个根因（本次不重复调查）：

1. 旧 `default_workspace_fetch()` 在容器里执行 `subprocess.run(["ssh", ...])`，
   而 `python:3.11-slim` 镜像里没有 `ssh`，直接 `FileNotFoundError`；
   2026-11-26 18:54 的日志即
   `workspace_sync_failed lease_id=056bb4de6bdd stage=fetch error=FileNotFoundError`。
2. 同步源 `WORKSPACE_EXEC_HOST = 8.219.203.228` 是已解绑的旧执行端，链路已死；
   控制面 `/home/collin/newapi` 才是最新源（main 5ede693，349M）。

因此把同步源从「远端执行端」改为「控制面本地目录」，用**本地 tar**取代 ssh：

```
新租约 bootstrap 成功 → active
  → 后台线程 sync_workspace()（不阻塞租约）
  → workspace_fetch()：tar -czf - -C /home/collin --exclude=node_modules -- newapi/src ...
  → base64 分片经 execute_code 写入 Colab kernel
  → 远端解压到 /work/newapi
```

选本地 tar + 只读挂载，而不是 bridge 同步通道：改动最少、无额外鉴权/排队依赖，
且控制面文件在容器里以只读方式出现，打包过程不可能污染源文件。

## 改了哪些文件

| 文件 | 改动 |
| --- | --- |
| `Dockerfile` | 在已有的 `apt-get install -y --no-install-recommends curl ca-certificates bash rclone` 同一行加入 `openssh-client`，让镜像里有 `ssh`/`scp`（供运维和远端同步通道用；workspace 同步本身已不依赖 ssh）。 |
| `harness/executor_lease.py` | 删除死掉的 `WORKSPACE_EXEC_HOST`；新增 `WORKSPACE_SRC_ROOT = "/home/collin"`（`WORKSPACE_PATHS` 不变：`newapi/src`、`newapi/tests`、`newapi/reports`、`newapi/package.json`、`newapi/DESIGN.md`）。`default_workspace_fetch(root=...)` 改为本地 `tar -czf - -C <root>`，排除任意层级 `node_modules`，源缺失/打包失败/空 tarball 都抛带上下文的 `RuntimeError`。`LeaseConfig.workspace_exec_host` 改为 `workspace_src_root`，`LeaseManager` 默认 fetch 用它。`sync_workspace()` 的 fetch/upload 失败日志改为带打码后的异常文本（原来只有类型名）。 |
| `tests/test_executor_lease.py` | 新增 `WorkspaceFetchTest`：用临时目录造一份控制面风格的 `newapi` 树，验证 gzip tarball 只含 `WORKSPACE_PATHS`、排除顶层/嵌套 `node_modules`、文件内容正确、源缺失时明确报错、manager 默认 fetch 走配置里的本地根目录；并把既有失败用例改成断言 `stage=fetch` 日志含具体错误文本且租约仍 active。 |
| `reports/workspace-sync-fix-20261126.md` | 本报告。 |

失败语义保持不变：`workspace_fetch()` 抛错时 `sync_workspace()` 记
`workspace_sync_failed ... stage=fetch error=...` 并返回 `False`；上传/解压失败记
`stage=upload` 并返回 `False`；`_bootstrap` 只在租约已是 `active` 后通过
`_spawn(_sync_workspace_worker, ...)` 后台调用，任何同步失败都不会改租约状态。
`_recover` 不触发同步（同一 runtime，`/work` 仍在）。

## 测试怎么跑的

在 Colab runtime 的独立 worktree（`/work/colab-lab-workspace-sync-fix`，避免与并行会话
共用工作树互相覆盖）执行：

```console
$ python3 -m pytest tests/test_executor_lease.py -q
................................................................ [100%]
68 passed in 2.88s
```

其中包含新增的 3 个 `WorkspaceFetchTest` 用例与增强后的失败日志用例；
`tarball 打包路径` 是真实跑 `tar` + `tarfile` 解包校验，不 mock 打包过程。

补充：全量 `python3 -m pytest -q` 在这个 runtime 里本来就有环境性失败/超时
（例如 `test_check_optional_deps_reports_status` 因未安装可选依赖
`mcp_server_colab_exec` 而失败，另有网络相关用例挂住），与本改动无关；本次以
目标模块 `tests/test_executor_lease.py` 全绿为准。

静态检查：runtime 未安装 `ruff` / `black`，未运行；改动按仓库 line-length=100 约定书写。

## 部署步骤（本次未执行：没有部署、没有重启容器）

1. 在控制面取分支（若 push 成功）：
   ```bash
   cd /home/collin/colab-lab
   git fetch origin
   git checkout colab-lab-workspace-sync-fix-20261126 && git pull --ff-only
   ```
2. 给 admin 容器加一个只读挂载（在 `/home/collin/colab/docker-compose.yml` 的
   该服务 `volumes:` 里追加一行，保留原有全部挂载）：
   ```yaml
   volumes:
     - /home/collin/newapi:/home/collin/newapi:ro
   ```
   容器里只需 `/home/collin/newapi` 可见；`WORKSPACE_SRC_ROOT` 默认是 `/home/collin`。
3. 重编镜像（新增 `openssh-client` 不会进代码层，必须重新 build）：
   ```bash
   cd /home/collin/colab-lab
   docker build -t colab-lab:local .
   ```
   线上若用 `ghcr.io/stickland1101/colab-lab:latest`，按现有发布流程重新打 tag/push。
4. 重建容器使挂载和镜像生效（会短暂中断 admin）：
   ```bash
   cd /home/collin/colab
   docker compose up -d --force-recreate
   ```
5. 验证（不新建租约也能验源）：
   ```bash
   docker exec <admin-container> ls /home/collin/newapi/src
   docker exec <admin-container> python3 -c \
     "import sys; sys.path.insert(0,'/app/harness'); import executor_lease as e; \
      b=e.default_workspace_fetch(); print(len(b), b[:2])"
   ```
   然后新建一条租约，日志应出现 `workspace_synced lease_id=... bytes=...`，且新租约
   `/work/newapi` 下有 `src/`、`tests/`、`reports/`、`package.json`、`DESIGN.md`，
   没有 `node_modules`。
6. 回滚：恢复旧 compose 挂载、用旧镜像重建容器，并切回原分支；本改动不写租约 state
   之外的持久化数据，回滚不需要迁移文件。

## 提交 / 推送

提交：分支 `colab-lab-workspace-sync-fix-20261126` 的最新提交
`fix(workspace): sync new leases from control-plane newapi tarball`
（从 `2244b3c` 切出；未合 main）。

**push 未完成**：在 Colab runtime 里执行
`git push -u origin colab-lab-workspace-sync-fix-20261126` 报
`could not read Username for 'https://github.com'`：runtime 没有任何 GitHub 凭证；
控制面 bridge 的 `agent` 后端同时返回 503，无法借道控制面执行 push。
本次没有部署、没有重启容器。提交已导出为
`/work/colab-lab/reports/workspace-sync-fix-20261126.patch`，请在控制面执行：

```bash
bridge sync pull /home/collin/colab-lab   # 把 patch 从 runtime 拉回控制面
cd /home/collin/colab-lab
git switch -c colab-lab-workspace-sync-fix-20261126 2244b3c
git am ../reports/workspace-sync-fix-20261126.patch
git push -u origin colab-lab-workspace-sync-fix-20261126
```

> 注意：Colab runtime 的 `/work/colab-lab` 被并行会话/bridge auto_push 共用，
> 本次改动在独立 worktree `/work/colab-lab-workspace-sync-fix` 中完成并提交，
> 避免被并行会话覆盖。

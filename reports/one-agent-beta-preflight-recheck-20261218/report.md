# one-agent beta 提升 preflight 复核（2026-12-18，纯报告）

- 分支：`fix/one-agent-beta-preflight-recheck-20261218`（从 `origin/beta` 切出，只新增本报告）
- 会话目录：`/tmp/lane-beta-recheck-2233/`
- 隔离 clone：`/work/one-agent-beta-recheck-2233`
- 性质：**纯报告**，不改产品代码；不合并、不提升、不部署 `beta`/`main`。
- 状态：**checkpoint**（静态证据已出；测试与 HTTP 冒烟随后补入最终提交）。

## 0. Gate0

**PASS**（本机 hostname=`c158420dc3e3`；12 位 hex 本身不作为沙箱证据，以下为正面核验）：

- `/work` 真实存在；`df -h /work` 可用 107G（≥20G）。
- `/work/one-agent` 是 git 仓（`git rev-parse --show-toplevel` → `/work/one-agent`）。
- remote：`origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`。
- `insteadOf` 原文（/work 仓与 global 均有）：
  `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`
- `credential.helper` = `!cred-git-helper`（`/usr/local/bin/cred-git-helper` 存在）。
- 隔离 clone 成功，未匿名直连 GitHub 私仓。

## 1. 现场双头与祖先关系

`git ls-remote origin refs/heads/beta refs/heads/main`（2026-12-18T15:05:17Z）：

```text
1b192d49fdba9f41b772f78020a10007ff047bda	refs/heads/beta
666b198c2d2197ab50b5240587656652a3708f05	refs/heads/main
```

- beta = `1b192d49fdba9f41b772f78020a10007ff047bda`（含 6184 assets 清理 `f340a7f` 的合并 `1b192d4`）
- main = `666b198c2d2197ab50b5240587656652a3708f05`

```console
$ git merge-base --is-ancestor origin/main origin/beta; echo $?
0
$ git merge-base --is-ancestor origin/beta origin/main; echo $?
1
$ git merge-base origin/beta origin/main
666b198c2d2197ab50b5240587656652a3708f05
$ echo "beta-only=$(git rev-list --count origin/main..origin/beta) main-only=$(git rev-list --count origin/beta..origin/main)"
beta-only=72 main-only=0
```

结论：**main 是 beta 的祖先，beta 不是 main 的祖先；main-only=0，`main -> beta` 可 fast-forward。**

## 2. live bundle 闭包

- `public/index.html:42` 唯一模块入口：`<script type="module" crossorigin src="/assets/wave3-app-DqWKKpuX.js">`
- 以该入口为根，用 beta 内 `reports/one-agent-assets-wave3-cleanup-20261218/audit_closure.py` 对 `public/assets` 做引用闭包：

```console
$ python3 scripts/wave3_entry.py resolve --index public/index.html
wave3-app-DqWKKpuX.js
$ python3 reports/one-agent-assets-wave3-cleanup-20261218/audit_closure.py public/assets wave3-app-DqWKKpuX.js | head -1
25
```

- 闭包总数 **25**；其中 `wave3-app-*` **25/25** 全部可达；非 wave3 文件 0。
- 仓内现有 `wave3-app-*` 共 63 个，闭包外的为历史/回滚资产，本次不删。

## 3. release 脚本选 bundle 逻辑

`scripts/build-wave3-release.sh`（beta 当前版本）已不是“从 `public/assets` 全量挑第一个”：

- 构建到一次性目录：`build_dir=$(mktemp -d ...)`，`npm run build:wave3 -- --outDir "$build_dir"`。
- 选择入口：`entry=$(python3 scripts/wave3_entry.py select --dir "$build_dir/assets")`。
- `wave3_entry.py select` 要求“恰好一个含 `mcp-server-retry` 的 `wave3-app-*.js`”，0 个或多于 1 个均退出 1。
- `--check` 模式把源码构建结果与 `public/index.html` 指向的已提交 bundle 做 `cmp`，落后即失败。

## 4. 金库入口现状

- `rg -n -i 'vault|金库' src worker scripts` 仅剩 `src/app/error-plain.ts:5`、`:18` 两行历史错误码/注释。
- `src/app/entry-secret-source.ts` 不存在（已移除）。
- live bundle `wave3-app-DqWKKpuX.js` 中 `vault` 命中数 = **0**。
- `public/index.html` 无金库/解锁文案。

## 5. 结论（checkpoint）

静态四项证据均为 **GO**：双头关系可 FF、live 闭包 25/25、release 选入口逻辑安全、金库入口已移除。
5902 曾 NO-GO 的“bundle 落后”需用 `build-wave3-release.sh --check` 的本次重建结果最终确认；全量测试与 HTTP 真启动冒烟随后补入。

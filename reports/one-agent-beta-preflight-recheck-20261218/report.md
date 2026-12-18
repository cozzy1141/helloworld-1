# one-agent beta 提升 preflight 复核（2026-12-18，纯报告）

- marker：`ONE-AGENT-BETA-PREFLIGHT-RECHECK-DONE`
- 分支：`fix/one-agent-beta-preflight-recheck-20261218`（从 `origin/beta` 切出，只新增本报告）
- 会话目录：`/tmp/lane-beta-recheck-2233/`
- 隔离 clone：`/work/one-agent-beta-recheck-2233`
- 性质：**纯报告**，不改产品代码；不合并、不提升、不部署 `beta`/`main`。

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

### 5902 NO-GO（bundle 落后）复核

本次在 clone 内真跑：

```console
$ bash scripts/build-wave3-release.sh --check
...
✓ built in 20.79s
wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js
wave3 bundle sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
rc=0
```

源码重建入口与已提交 live 入口同为 `wave3-app-DqWKKpuX.js`，`cmp` 通过。**5902 的“bundle 落后”已不再成立。**

## 4. 金库入口现状

- `rg -n -i 'vault|金库' src worker scripts` 仅剩 `src/app/error-plain.ts:5`、`:18` 两行历史错误码/注释。
- `src/app/entry-secret-source.ts` 不存在（已移除）。
- live bundle `wave3-app-DqWKKpuX.js` 中 `vault` 命中数 = **0**。
- `public/index.html` 无金库/解锁文案。

## 5. 测试

```console
$ bash tests/run_oa_wave3_full_suite.sh
1..693
# tests 693
# pass 692
# fail 0
# cancelled 0
# skipped 1
# todo 0
rc=0
```

纯报告无代码变更，因此不存在“先失败后绿”的修复证据（不适用）。

## 6. 冒烟

**纯报告无代码冒烟**；按验收要求补 HTTP 真启动冒烟。模块：`public/` 静态入口。

```console
$ python3 -m http.server 2233 --bind 127.0.0.1 --directory public
Serving HTTP on 127.0.0.1 port 2233 (http://127.0.0.1:2233/) ...
$ curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' http://127.0.0.1:2233<path>
```

| 路径 | 结果 |
|---|---|
| `/` | HTTP 200 bytes=3249 |
| `/assets/wave3-app-DqWKKpuX.js`（live 入口） | HTTP 200 bytes=6726971 |
| `/assets/wave3-app-anthropic-messages-OcmNpttB.js`（闭包 chunk） | HTTP 200 bytes=218286 |
| `/assets/catalog-data-v3.js` | HTTP 200 bytes=140285 |
| `/assets/pi-logger-c5fd8d090d.js` | HTTP 200 bytes=7778 |
| `/favicon.1e6bda1f.ico` | HTTP 200 bytes=139538 |

服务端 access log 对以上请求均为 `200`；测试后已停止服务。

## 7. 新问题

**无。** 本次复核未发现新的阻断项。

## 8. 结论

**GO。**

- 双头：main=`666b198` 是 beta=`1b192d4` 的祖先，main-only=0，可 FF。
- live 闭包：25/25 可达。
- release 选入口：隔离构建 + 唯一 marker 选择；`--check` 通过，bundle 不落后。
- 金库入口：已移除，live bundle 0 残留。
- 全量测试 693（692 pass / 0 fail / 1 skipped），HTTP 关键页全部 200。

本 lane 只推报告分支，未合并/提升 `beta` 或 `main`。

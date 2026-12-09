# MS bootstrap workdir 修复报告（2026-12-09）

## 0. Gate0 / 前提 / 落点

- 执行落点 hostname：Gate0 `8fb24e7d41d1` → 迁移 `bcd018d90e7f` → 当前 `4bc341cebcf7`（pi-remote；未重启控制器）。
- 远端显式指定 `https://github.com/stickland1101/colab-lab.git`；未从租约文件推断。
- `~/.config/git/credentials` 已由 `/work/credstage/.git-credentials` 拷贝并 chmod 600（HOME=/tmp）。
- `git ls-remote ... refs/heads/main` rc=0，实际 main = `1cb766eaa913af2011f0573a90170613fa4404bf`。
- 任务前提写的是 f2c372c；main 已移动，本分支以实际 main 为前提（已核实并注明）。
- 分支 `fix/ms-bootstrap-workdir-20261209` 骨架提交 `0305351`（空报告文件）已先推送，再写代码。
- 未合 main、未部署、未重启控制器；Kaggle 路径 / relay 注册校验 / probe spec 均不动。

## 1. 复现红测（先写测试，后改代码）

新增 `tests/test_modelscope_lease.py::GeneratedAppBootstrapTest::test_install_pi_acp_pkg_creates_missing_work_parent`：
把 `PI_ACP_CJS/MJS` 指向不存在的 `work-recreated/` 子目录，用 `file://` 本地 bundle 复现新容器 `/work` 缺失。

旧代码输出（修复前，rc=1）：

```
url = 'file:///tmp/ms-lease-test-w9r80p0o/bundle-pi-acp.cjs'
dest = '/tmp/ms-lease-test-w9r80p0o/work-recreated/pi-acp-pkg.cjs.tmp'
E   FileNotFoundError: [Errno 2] No such file or directory: '.../pi-acp-pkg.cjs.tmp'
app.py:119: FileNotFoundError
FAILED tests/test_modelscope_lease.py::GeneratedAppBootstrapTest::test_install_pi_acp_pkg_creates_missing_work_parent
1 failed in 0.31s
```

根因：`_download` 直接 `open(dest + ".tmp", "wb")`，`install_pi_acp_pkg` 写 mjs 也不建父目录；
唤醒后新容器无 `/work`，两处都会 FileNotFoundError → `pi_acp=failed` → ACP 会话 Initialize 空壳。

## 2. 修复 1/2：workdir 建目录 + curl 快路径

- `harness/modelscope_lease.py` 生成的 `app.py`：`_download()` 在 `open(tmp)` 前
  `os.makedirs(dirname(abspath(dest)), exist_ok=True)`；`install_pi_acp_pkg()` 对
  `PI_ACP_CJS`、`PI_ACP_MJS` 两个父目录都先建目录 → 红测转绿。
- `ensure_curl()` 改为 **python 静态二进制快路径优先**（15s 超时），apt-get 只在
  静态下载不可用时跑（60s 上限）；`BRIDGE_CURL_URL/SHA256` 由 generation 构建期注入。
- 静态 curl：`moparisthebest/static-curl v8.21.0 curl-amd64`，sha256
  `e45ae1805ceb3f816e9768fbbaba05d98a2dc9c5577f66395f37660941d88e19`
  （上游 `sha256sum.txt`）；控制器 `resolve_static_curl()` 构建期下载一次核 sha 再注入
  `os.environ.setdefault(...)`，执行端 python 下载走同一 URL+sha。选择「构建期下载算 sha
  后注入」而非 vendored curl：避免把 6.5MB 二进制塞进每个 generation 仓库，仍免 apt。
- 定向测试（新代码）：

```
$ python3 -m pytest tests/test_modelscope_lease.py -q -p no:cacheprovider
69 passed, 2 warnings, 8 subtests passed in 4.53s
rc=0
```

- 其中 `test_install_pi_acp_pkg_creates_missing_work_parent` 由红转绿；
  `test_ensure_curl_python_fast_path_before_apt` 断言 apt 不再被调用；
  `test_ensure_curl_falls_back_to_apt_when_fast_path_unavailable` 覆盖兜底。

## 3. 工件持久化 / 打点

- **证据**：`harness/executor_lease.py` / `provider_bootstrap.py` / `colab_templates.py`
  的 Python bootstrap 有 `manifest.cache_dir` → `ARTIFACT_CACHE`，文档记录 bridge
  内置缓存默认 `/work/.cache/bridge/artifacts/sha256/<sha>`；但本仓库**没有**任何
  ModelScope `app.py` / bridge Go 侧「用 env 或 flag 指定 artifacts ensure 缓存目录」
  的代码证据 → 按任务口径明确记为**证据缺口**，不猜 flag。
- 据此实现 generation 构建期预下载：`build_vendor_specs()` 把静态 curl、node
  (`v22.14.0` 压缩包，sha 来自 `SHASUMS256.txt`)、pi (`@earendil-works/pi-coding-agent@1.8.0`
  tarball，现场算 sha256) 下载进仓库 `.ms-bootstrap/`，Dockerfile 增加
  `COPY .ms-bootstrap /app/.ms-bootstrap`；构建期一次性下载，之后走控制器缓存。
- 执行端 `ensure_vendored_artifacts()` 只做本地 sha 校验 + 拷贝/解压（30s 预算，
  marker 命中即跳过），并建 `node/npm/npx/pi` 软链；离线/损坏时回退原网络路径。
  测试用本地小 tar 包实测 <30s 且二次幂等；离线测试以 `MS_BOOTSTRAP_VENDOR=0` 关闭预装。
- `bootstrap_tooling()` 把 `vendor_s/curl_s/pi_acp_s/bootstrap_s` 与结果写入 `STATE`，
  `/status`、`/probe.json` 自动带出，便于核对唤醒窗口预算。
- 定向测试：

```
$ python3 -m pytest tests/test_modelscope_lease.py tests/test_bootstrap_credstage.py \
    tests/test_bootstrap_sha_hardfail.py tests/test_codex_bootstrap_install_20261209.py \
    tests/test_plug_provider_bootstrap.py tests/test_kaggle_bootstrap_register_wiring.py \
    -q -p no:cacheprovider
113 passed, 2 warnings, 8 subtests passed in 6.57s
rc=0
```

## 4. 双边全量 pytest

前提 main = `1cb766eaa913af2011f0573a90170613fa4404bf`，分支 HEAD = `b1718b3`；
后台分离运行并轮询日志（未前台阻塞 >4min）。

```
main:   25 failed, 1510 passed, 8 skipped, 66 subtests passed in 643.59s (0:10:43)  rc=1
branch: 25 failed, 1515 passed, 8 skipped, 2 warnings, 66 subtests passed in 644.61s  rc=1
main failures: 25, branch failures: 25
--- symmetric difference (comm -3) ---
symdiff lines: 0
```

失败集对称差为空；25F 是环境缺 `mcp_server_colab_exec` 等模块的 script-error 基线，
两边一致。新增 5 passed 来自本分支新增测试。

## 5. 部署建议（本刀未执行）

1. host sync：控制器主机先 `git fetch && git checkout fix/ms-bootstrap-workdir-20261209`
   到独立工作目录跑验证；确认后再由值班按常规流程同步到部署目录（本刀不动部署目录）。
2. MS tick 重启：同步后重启 ModelScope tick（只重启 MS tick，不碰 relay/其他控制器），
   让新 `SpaceBuilder` 在下一次 generation 构建时注入 curl URL+sha 与 `.ms-bootstrap`。
3. 新代际验证：观察下一次 sleeping→wake 新容器；读 `/status` 的
   `vendor_s/curl_s/pi_acp_s/bootstrap_s`（目标 curl+pi 双文件 <20s、总解压 <30s），
   确认 `/usr/local/bin/{curl,node,pi}` 可执行、`/work/pi-acp-pkg.{cjs,mjs}` 就位；
   再跑 pi-ms-cn-probe 真会话，要求 Initialize 成功、external_id 非空、有 transcript。
4. 回滚：分支提交逐条 revert；旧 generation 仍可用（新字段均为 env 可覆盖/缺失容错）。


## 6. 收尾补强（全量跑完后）

本地解压给 `node/npm/npx/pi` 软链目标补执行位（npm tarball 的 `cli.js` 常是 0644，
不补会重现 `/usr/local/bin/pi not found`）；测试 tar 包改为 0644 权限并断言
`os.access(..., X_OK)`。双边全量跑在补强前提交 `b1718b3`，补强后定向复跑：

```
$ python3 -m pytest tests/test_modelscope_lease.py -q -p no:cacheprovider
69 passed, 2 warnings, 8 subtests passed in 5.54s
rc=0
```

MS-BOOTSTRAP-WORKDIR-DONE

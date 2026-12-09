# MS bootstrap workdir 修复报告（2026-12-09）

## 0. Gate0 / 前提 / 落点

- 执行落点 hostname：Gate0 在 `8fb24e7d41d1`；会话迁移后继续在 `bcd018d90e7f`（pi-remote；未重启控制器）。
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

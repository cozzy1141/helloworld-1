# MS bootstrap workdir 修复报告（2026-12-09）

## 0. Gate0 / 前提 / 落点

- 执行落点 hostname：`8fb24e7d41d1`（pi-remote 执行端；未重启任何控制器）。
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

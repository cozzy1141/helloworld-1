# 报告：Public Release Bootstrap (E2 colab-lab) (PUBLIC-RELEASE-BOOTSTRAP-DONE)

repo=colab-lab

## 0. Gate0
- workdir /work/colab-lab, branch fix/public-release-bootstrap-20261224 from beta 3c344ae
- ls-remote HEAD verified, hostname 482fca083212, /work writable, df sufficient.
- 本路仅 E2 面；E1 bridge 面不展开。

## 1. 定位结果
- 下载器落点：harness/public_release_bootstrap.py（别名：release_bootstrap/bootstrap_release/public_release/release_downloader）。
- 失败分型：bootstrap_download_network / bootstrap_download_http_404 / bootstrap_sha_mismatch / bootstrap_exec_failed。
- 防 churn：harness/executor_lease.LeaseManager + harness/admin_app.App 的 record_bootstrap_failure / bootstrap_backoff_count / clear_bootstrap_backoff。

## 2. fail-first 验收
- 红（实现前）：下载器模块不存在 → ImportError (rc1)；防 churn 计数默认 0 且 ensure 正常创建。
- 绿（实现后）：
  - 下载 sha 命中+落位+缓存第二次零请求：PASS (rc0)
  - 404 → bootstrap_download_http_404，请求计数=1：PASS
  - 篡改 → bootstrap_sha_mismatch，无执行标记：PASS
  - 断网 → bootstrap_download_network，重试 3 次：PASS
  - 防 churn：同 version 确定性失败后 ensure 退避计数+1 且不立即重建：PASS
  - 三型 code 两两不同：PASS

## 3. 冒烟
- 命令：`PYTHONPATH=harness python3 -c "import public_release_bootstrap as p; print(p.download_release_asset.__name__)"`
- 结果：download_release_asset
- rc：0
- 全流程 fixture 冒烟 rc0（本地 HTTP asset，sha 命中、chmod 0755、原子 rename）。

## 4. 新问题
无。

## 5. 支头
- HEAD: c57ca1df2e6a15e0e758b2010950fa0dc8bc01da
- branch: fix/public-release-bootstrap-20261224
---
PUBLIC-RELEASE-BOOTSTRAP-DONE
EOF
echo done
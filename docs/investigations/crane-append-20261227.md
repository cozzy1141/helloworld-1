# crane append 实现（调查 7/16）

定位：快速班补最后一公里。registry cache 解重编、层 digest 复用解传输；
append 只在「base 不变+只换二进制」时省掉整镜像构建与大层上传。

## 包内
- `scripts/ci/crane_append.py`：确定性 layer（uid/gid/mtime=0、0755、排序、
  gzip mtime=0）+ 三护栏 fail-closed（base 钉 digest / 变更白名单
  cmd+internal+go.mod/sum / 二进制齐全），exit 3=FULL_BUILD_REQUIRED。
- `scripts/ci/test_crane_append.py`：5 断言（确定性/白名单/未知/缺件）。
- `.github/workflows/crane-append.yml`：dispatch 手动、默认 dry-run、
  compile 并行 7 二进制、crane v0.22.1 钉版、report artifact。

## target 映射（对 Dockerfile COPY 核）
relay=bridge；executor=+cred-lease/helper；
control=bridge/a2a/cred-key/broker/lease/acp-remote。
control 的 scripts/deploy 文件变更不在白名单→全量，防 config/脚本漂移。

## 验收门（首跑）
1. dry-run report layer_bytes ≤40MB、files sha 与 compile 产物一致。
2. execute 后 crane digest 回读、部署端 pull 增量（Already exists 大层）、
   容器 healthy、二进制 sha 对清单。
3. 与同 SHA 全量构建镜像对账：二进制 sha 一致（digest 可不同）。
任一 FAIL 回退 docker.yml 全量 tag，append tag 不进部署指针。

## 风险
config/entrypoint/env 继承 base 不可改；删文件需 whiteout（本包不做，
删除类变更走全量）；provenance 缺失；lane 不 append（不发布）。
未真跑 Actions 前不算 PASS。

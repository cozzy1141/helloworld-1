# 生产本地 shadow 克隆（prod-local-shadow）

目标：新端 8.221.108.244 单写者不双写的前提下，在同机起 shadow 克隆——
同 digest 二进制 + DB 只读快照，healthz 真读 JSON `{"ok":true}`。
校验器：`cmd/prod-shadow-check`（`internal/prodshadow.Check`），fail-closed。

## 场景表（冻结，change_kind=infra，必需类 integration/acceptance/regression）

- Given prod/shadow 同 digest、快照只读且 sha256/来源/时间齐、healthz JSON ok=true、
  shadow 与单写者同机且 ReadOnly=true，When Check，Then OK=true 并报快照 sha。
- 反例逐条 fail-closed：digest 不等/畸形、快照=生产 DB 路径、快照可写、sha 不符/缺失、
  来源空、时间零值/未来、healthz 非 200/HTML/ok=false、shadow 异机、ReadOnly=false、
  healthz URL 畸形或非 /healthz 路径。

## 真行步骤（SSH 单窗，单写者；本文件不授权双写）

1. 记录 prod 镜像 digest：`docker inspect --format '{{index .RepoDigests 0}}' <prod容器>`
   （或 compose 镜像的 digest pin），shadow 必须用同一 digest，禁止 tag 漂移。
2. 只读快照（不锁生产写者长事务）：`sqlite3 <prod-db> ".backup <snapshot路径>"`
   或 `VACUUM INTO`；随后 `chmod 400 <snapshot>`、`sha256sum <snapshot>`，
   记录来源（8.221.108.244 / prod DB 路径 / backup 方法）与时间（RFC3339）。
3. shadow 以只读方式挂载快照（文件 400 + 挂载 ro），端口只绑本机回环，
   不接生产写流量、不写任何生产路径。
4. 真读验收：`prod-shadow-check -prod-digest … -shadow-digest … -prod-db … \
   -snapshot … -snapshot-sha256 … -snapshot-source … -snapshot-taken-at … \
   -healthz-url http://127.0.0.1:<port>/healthz -writer-host 8.221.108.244 \
   -shadow-host 8.221.108.244 -read-only`，rc=0 且 JSON ok=true 才算 L2+L3 真行；
   输出（digest/快照 sha/healthz 响应）入 envelope，禁止只报进程存活。
5. 验收后停 shadow、删快照或归档只读，确认生产仍为唯一写者。

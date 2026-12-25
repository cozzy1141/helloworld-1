# SPAWN-PROBETRANS-DONE
迁移/resume repo probe transient 终局：预算耗尽 blocked inbox 行此前无 requeue/classification 标记（部署窗已有），successor 无法消费、session 终局丢失。现 transient+repo_probe_transient 走 noteMigrationBlockedClassified(requeue=true, classification=repo-probe-transient)；permanent/非 transient 不标记。
红 rc=1 undefined migrationExhaustedRequeue → 绿 vet+定向 ok 3.048s。合并≠部署≠启用；S7 部署后 probe transient 耗尽 inbox 行带 requeue+successor 新 external。

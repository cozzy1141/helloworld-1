# SNT1 survival schema

Marker: `SNT1-SCHEMA-DONE`

Branch: `feat/snt1-survival-schema-20261204`

## Scope

三源 survival JSONL 写入器、事件折叠、桥接 sessions join，以及现有生命周期记录点接线。调度、drain、预算语义保持不变。

## Validation

待填写：定向测试、全量测试、main 基线对账、真实事件 fixture。

检查点：续跑回合从 2e5fbbe 继续；本提交仅验证推送链路（push chain check）。

## Mapping and limitations

待填写。

## Deployment boundary

首个真实部署后的全生命周期行由合入车产生；本报告中的 Kaggle T104708 是离线 fixture fold 证据。

SNT1-SCHEMA-DONE

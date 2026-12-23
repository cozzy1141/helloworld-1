#!/usr/bin/env python3
"""把 colab-lab vault.json 的加密条目导入统一 bridge.db cred_secrets。

用法：
    python3 harness/cred_import.py --json
    python3 harness/cred_import.py --vault /path/vault.json --key-file /path/master.key \
        --db /path/bridge.db --cred-key-file /path/cred-broker/master.key

安全约束：
- 主密钥只从 0600 文件读取，绝不打印、不入库；
- 明文只在进程内存中短暂出现，报告只输出条目名/数量/指纹摘要；
- 导入与 cred_events 的 cred.import 事件在同一 SQLite 事务内提交；
- 默认不覆盖已存在且指纹不同的条目，需显式 --overwrite。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import cred  # noqa: E402
import cred_db  # noqa: E402


def _summary(report: dict) -> str:
    return (
        f"vault_total={report['vault_total']} imported={report['imported']} "
        f"updated={report['updated']} skipped_existing={report['skipped_existing']} "
        f"db_total={report['db_total']} "
        f"fingerprint_matched={report['fingerprint_matched']} "
        f"fingerprint_mismatched={report['fingerprint_mismatched']} "
        f"roundtrip_matched={report['roundtrip_matched']} "
        f"reconciled={'yes' if report['reconciled'] else 'no'}"
    )


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="导入 vault 条目到统一凭证库 cred_secrets")
    ap.add_argument("--vault", default=None, help="vault.json 路径（默认按 COLAB_LAB_CONFIG）")
    ap.add_argument("--key-file", default=None, help="vault master.key 路径")
    ap.add_argument("--db", default=None, help="bridge.db 路径（默认跟随配置）")
    ap.add_argument("--cred-key-file", default=None, help="cred-broker master.key 路径")
    ap.add_argument("--overwrite", action="store_true", help="指纹不同时覆盖已有 DB 条目")
    ap.add_argument("--dry-run", action="store_true", help="只对账不写入")
    ap.add_argument("--reconcile-only", action="store_true", help="只读对账，不导入")
    ap.add_argument("--json", action="store_true", help="输出 JSON 报告")
    args = ap.parse_args(argv)

    vault = cred.Vault(args.vault, args.key_file)
    try:
        if args.reconcile_only:
            report = cred_db.reconcile_vault(
                vault, db_path=args.db, key_path=args.cred_key_file
            )
            report.setdefault("imported", 0)
            report.setdefault("updated", 0)
            report.setdefault("skipped_existing", 0)
            report.setdefault("failed", 0)
        else:
            report = cred_db.import_vault(
                vault,
                db_path=args.db,
                key_path=args.cred_key_file,
                overwrite=args.overwrite,
                dry_run=args.dry_run,
            )
    except cred_db.CredDBError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 3
    except cred.VaultError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 3

    if args.json:
        print(json.dumps(report, ensure_ascii=False, sort_keys=True))
    else:
        print(_summary(report))
    return 0 if report.get("reconciled") and not report.get("failed") else 1


if __name__ == "__main__":
    sys.exit(main())

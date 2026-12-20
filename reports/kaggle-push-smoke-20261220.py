#!/usr/bin/env python3
"""6893 冒烟替代证据：真跑控制器一轮 + 真 ``kaggle kernels push`` 子进程路径。

环境没有 Kaggle 凭据（token 文件不存在，env 也无 KAGGLE_USERNAME/KAGGLE_KEY），
无法向 kaggle.com 推真 kernel。本脚本因此只替换最外层的 ``kaggle`` 可执行文件：
控制器、KernelBuilder、CliKaggleApi、subprocess 调用链都是真的；桩 CLI 会校验
``kaggle kernels push -p <dir>`` 的目录里确实有 script.py + kernel-metadata.json，
并把收到的 argv/文件名写入记录文件。不联网、不读真实 token。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import kaggle_lease as kl  # noqa: E402

FAKE_CLI = r'''#!/usr/bin/env python3
import json
import os
import sys
from pathlib import Path

argv = sys.argv[1:]
record = Path(os.environ["SMOKE_PUSH_RECORD"])
if argv[:2] != ["kernels", "push"] or len(argv) != 4 or argv[2] != "-p":
    print("unexpected argv: " + repr(argv), file=sys.stderr)
    raise SystemExit(2)
workdir = Path(argv[3])
script = workdir / "script.py"
meta = workdir / "kernel-metadata.json"
if not script.is_file() or not meta.is_file():
    print("missing kernel files in " + str(workdir), file=sys.stderr)
    raise SystemExit(3)
doc = json.loads(meta.read_text())
if doc.get("code_file") != "script.py" or str(doc.get("id", "")).count("/") != 1:
    print("bad metadata: " + repr(doc), file=sys.stderr)
    raise SystemExit(4)
record.write_text(json.dumps({
    "argv": argv[:2],
    "workdir": str(workdir),
    "files": sorted(p.name for p in workdir.iterdir()),
    "kernel_id": doc["id"],
}, sort_keys=True) + "\n")
print("Kernel push smoke stub: accepted " + doc["id"])
raise SystemExit(0)
'''


class _Issuer:
    def issue(self, backend: str = "kaggle", ttl: int = 600) -> str:
        return "s" * 32


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="kaggle-push-smoke-") as raw_tmp:
        tmp = Path(raw_tmp)
        os.environ["SURVIVAL_LOG_PATH"] = str(tmp / "survival.jsonl")
        os.environ["COLAB_LAB_SENTINEL_STATE"] = str(tmp / "sentinel.json")
        record = tmp / "push-record.json"
        os.environ["SMOKE_PUSH_RECORD"] = str(record)

        fake = tmp / "kaggle"
        fake.write_text(FAKE_CLI)
        fake.chmod(0o755)

        token = tmp / "token"
        token.write_text("smoke-user:smoke-key-not-real\n")
        account = kl.KaggleAccount(
            slug="balsercamps",
            username="smoke-user",
            token_file=str(token),
            enabled=True,
            max_starts_per_day=10,
            max_concurrent=1,
        )
        cfg = kl.KaggleLeaseConfig(
            state_file=str(tmp / "lease.json"),
            state_dir=str(tmp / "state"),
            nonce_channel="env",
            claim_url="http://127.0.0.1:1/v1/executor/claim",
            claim_backend="kaggle",
            claim_ttl_s=60,
            dataset_settle_s=0.0,
            bootstrap_path=str(ROOT / "kaggle" / "bootstrap.py"),
            max_starts_per_day=10,
            session_max_s=3600,
            drain_at_s=3300,
            drain_grace_s=60,
        )
        ctrl = kl.KaggleLeaseController(
            cfg,
            [account],
            api=kl.CliKaggleApi(bin=str(fake)),
            store=kl.LeaseStore(tmp / "state.json"),
            budget=kl.StartBudget(tmp / "budget.json", 10),
            claimer=_Issuer(),
            channel=kl.KernelNonceChannel("env"),
            builder=kl.KernelBuilder(cfg.bootstrap_path, root=tmp / "kernels"),
            now=lambda: 1_800_000_000.0,
            sleep=lambda _s: None,
        )
        rec = ctrl._start_lease(account, 1_800_000_000.0)
        if rec is None:
            print("CONTROLLER_ROUND_FAILED last_error=" + repr(ctrl._last_error))
            return 1
        pushed = json.loads(record.read_text())
        assert pushed["argv"] == ["kernels", "push"], pushed
        assert pushed["files"] == ["kernel-metadata.json", "script.py"], pushed
        print(f"CONTROLLER_ROUND_OK ref={rec['ref']} status={rec['status']}")
        print("PUSH_RECORD " + json.dumps(pushed, sort_keys=True))
        print("LAST_ERROR " + repr(ctrl._last_error))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())

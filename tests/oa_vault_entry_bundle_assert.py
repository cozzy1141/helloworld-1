#!/usr/bin/env python3
"""G0 rebuilt-product assertion for the wave3 entry bundle.

Checks the *emitted* bundle (not the source) for the deployment switch:

  1. no `??"env"` / `:\"env\"` short-circuit fallback to the plaintext path,
  2. the `vault` default literal is present (resolveSecretSource's `?? "vault"`),
  3. the runtime injection slot `__OA_SECRET_SOURCE__` is present,
  4. the fail-closed `INVALID_SECRET_SOURCE` branch survived minification.

Usage: oa_vault_entry_bundle_assert.py --js public/assets/wave3-app-<hash>.js
Exit 0 = all PASS, 1 = FAIL (prints one line per check).
"""
import argparse
import sys


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument(
        "--expect",
        choices=("vault", "env"),
        default="vault",
        help="baked entry switch: vault = default build, env = rollback build",
    )
    args = ap.parse_args()

    with open(args.js, "r", encoding="utf-8", errors="replace") as handle:
        text = handle.read()

    checks = [
        # The G0 defect shape: a literal env default baked into the entry.
        ("no env fallback (??\"env\")", text.count('??"env"') == 0, text.count('??"env"')),
        ("no env cast (\"env\" as source const)", 'SECRET_SOURCE="env"' not in text, 0),
        ("vault default literal present (??\"vault\")", text.count('??"vault"') >= 1, text.count('??"vault"')),
        ("runtime slot __OA_SECRET_SOURCE__ present", "__OA_SECRET_SOURCE__" in text, 1 if "__OA_SECRET_SOURCE__" in text else 0),
        ("fail-closed INVALID_SECRET_SOURCE present", "INVALID_SECRET_SOURCE" in text, 1 if "INVALID_SECRET_SOURCE" in text else 0),
    ]
    if args.expect == "vault":
        # Unset build: the Vite define is "" so the baked switch is `i0("")`
        # and `resolveSecretSource` applies `?? "vault"`.
        checks.append(("build-time switch unset (baked i0(\"\"))", 'i0("")' in text, text.count('i0("")')))
    else:
        # Rollback build: `OA_SECRET_SOURCE=env npm run build:wave3` bakes
        # `i0("env")`, which must win at entry over the vault default.
        checks.append(("build-time switch baked to env (i0(\"env\"))", 'i0("env")' in text, text.count('i0("env")')))
        checks.append(("no vault default short-circuit", 'i0("vault")' not in text, text.count('i0("vault")')))

    failed = 0
    print(f"bundle: {args.js} ({len(text)} bytes)")
    for label, ok, seen in checks:
        print(f"  [{'PASS' if ok else 'FAIL'}] {label} (count={seen})")
        if not ok:
            failed += 1
    print(f"RESULT: {'PASS' if failed == 0 else 'FAIL'} ({len(checks) - failed}/{len(checks)})")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
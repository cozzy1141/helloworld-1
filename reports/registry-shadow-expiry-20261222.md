# Registry shadow expiry (REGISTRY-SHADOW-EXPIRY-DONE)

- Lane: `fix/registry-shadow-expiry-20261222`
- Repo/baseline: bridge `beta@9b9a9b96` (7797 merge of 7784+7788, frozen pending deploy; main `af26006a`)
- Scope: registry registration only. No env, no dual-write, no schema/new table, no production change.

## Gate0 landing check

| Check | Result |
|---|---|
| hostname is not control plane `hcss-ecs-47d5` | `e3ecd5f984fe` (12-hex alone does not prove sandbox; other checks below used) |
| `/work` exists and target is a git repo | yes, `/work/lane-registry-shadow-20261222` is a git clone of `stickland1101/bridge` |
| remote resolves to broker via insteadOf | global `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/` (and `git@github.com:`); `git ls-remote https://github.com/stickland1101/bridge.git refs/heads/beta` -> `9b9a9b96...` |
| disk | `overlay 108G 1.7G 107G 2% /` |

The prior checkout was lost during session migration. It was reconstructed by a shallow clone from the broker
(`git clone --depth 1 --branch beta https://github.com/stickland1101/bridge.git`), never by anonymous direct
access to a private GitHub repo. No credential value is recorded here.

## Acceptance first: validator rc=1 reproduced, then fixed

Before (baseline `9b9a9b96`, exact original text):

```text
$ python3 scripts/validate-lifecycle-registry.py
RED disk-retention-dryrun-owner: Expires 2026-12-29 is 8d after 2026-12-21, max for shadow is 7d
RC=1
```

After (only `docs/lifecycle-registry.md` changed):

```text
$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=104 cap=42 dead-code=7 dual-write=13 kill-switch=20 shadow=14 workaround=8
RC=0

$ python3 scripts/validate-lifecycle-registry.py --self-test
RED  missing-field: line 4: expected 9 fields, got 8
RED  expired-over-14d: mini-cap: Expires 2027-01-05 is 15d after 2026-12-21, max for cap is 14d
RED  no-owner: mini-cap: missing Owner (use keeper when unowned)
RED  cap-no-source: mini-cap: cap Evidence missing source=<estimate|external|measured|none|taskbook|user>
GREEN positive fixture: 3 rows valid
RC=0
```

The four RED lines are the expected negative fixtures; `--self-test` itself is rc=0.

## Code reality and decision

Retention is **not** truly in apply mode in production:

- `deploy/disk-retention-policy.json`: `defaults.dry_run=true`; `apply_gate.enabled=true` with
  `ack=keeper-reviewed-dryrun`; `--apply` is inert without the ack.
- `deploy/cron/bridge-disk-retention.cron`: active production line has no `--apply`; the apply line is commented.
- `deploy/systemd/bridge-disk-retention.service`: `ExecStart` has no `--apply`.
- `reports/disk-retention-20261222.md:8` and `:287-288`: no production `--apply` was run; control-plane
  cutover/ack is still outstanding.

Therefore the shadow row stays (owner not truly enabled). The registration now records
`Expires=2026-12-28` (7-day hard expiry from base `2026-12-21`), a `2026-12-24` 3-day review checkpoint,
owner `keeper/main-session` control-plane owner, and the existing cutover condition plus an explicit
hard-stop path: if not cut over by `2026-12-28`, remove cron/units or file a new row with new evidence.
`policy shadow.exit_date=2026-12-29` is explicitly marked as over the shadow maximum and **not** an extension.
This is not a date-only edit: the status records that production apply is not enabled.

## Conflict surface (7796)

`fix/disk-retention-audit1118-20261222` also modifies `docs/lifecycle-registry.md` (file-level overlap), but
`git diff 9b9a9b96 FETCH_HEAD -- docs/lifecycle-registry.md` shows it does **not** touch the
`disk-retention-dryrun-owner` row (it removes the env registry section and edits workaround/kill-switch rows).
This lane changed only that one row. `deploy/disk-retention-policy.json` and `docs/disk-retention.md` were left
to the retention owner to avoid same-domain conflict.

## Whole-tree gate

```text
$ go build ./...
BUILD_RC=0
$ go vet ./...
VET_RC=0
```

## Smoke (real runs, exact commands)

Registry validator (module `scripts/validate-lifecycle-registry.py`): commands and rc text above (1 -> 0).

Retention dry-run zero-write (module `deploy/disk-retention.py`):

```bash
tmp=$(mktemp -d /tmp/registry-shadow-smoke.XXXXXX)
mkdir -p "$tmp/root/old" "$tmp/state"
printf 'keep-me\n' > "$tmp/root/old/plain.txt"
before=$(sha256sum "$tmp/root/old/plain.txt" | cut -d' ' -f1)
python3 deploy/disk-retention.py --root "$tmp/root" --config deploy/disk-retention-policy.json \
  --disk-free-gib 100 --state "$tmp/state" --lock "$tmp/lock" --no-alert \
  --shadow-records "$tmp/state/shadow.json" --heartbeat "$tmp/state/heartbeat.json" \
  > "$tmp/out.jsonl" 2> "$tmp/err"
# RC=0
# summary: mode=dry-run apply_requested=False apply_gate=not-requested
#          actions=0 reclaimed_bytes=0 errors=0
# tree sha256 before=after=60d8b5ad876211494154448e80a187a80db2bfc9a5b608fce966dfb286d9ec77
```

Only the heartbeat/shadow JSON were written outside the fixture root (expected); no file under `--root` changed.
The shadow JSON still shows `shadow_exit_date=2026-12-29` because it comes from the policy; that inconsistency
is recorded as debt below.

## Full process section

- **Touched resources**: `docs/lifecycle-registry.md` (one row); new
  `reports/registry-shadow-expiry-20261222.md`; isolated clone `/work/lane-registry-shadow-20261222`;
  temporary fixture `/tmp/registry-shadow-smoke.*`; remote branch `fix/registry-shadow-expiry-20261222`.
  No production file, control-plane host, cron/systemd unit, DB, image, container or credential was touched.
- **What if not exists**: checkout missing -> check insteadOf, then isolated clone from broker (done). Validator
  missing -> no task. Policy missing -> dry-run would fail with a config error, not fake a pass. No new env/table.
- **Debts into PLAN**: (1) `policy shadow.exit_date=2026-12-29` exceeds the 7-day shadow max and must be
  aligned to `<=2026-12-28` or renewed with new evidence by the retention owner (same domain as 7796);
  (2) control-plane `--apply` cutover/ack and first real reclaim measurement remain outstanding;
  (3) review the shadow records at `2026-12-24`; (4) land 7783/7796 retention fixes and re-run this validator.
- **New problems**: none beyond the known policy exit-date inconsistency (debt above). The session-migration
  checkout loss was recovered by the broker clone; no work product was lost (preserved patch was empty).

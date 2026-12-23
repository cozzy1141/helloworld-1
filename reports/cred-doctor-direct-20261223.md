# cred doctor direct-fetch grading (CRED-DOCTOR-DIRECT-DONE)

Branch: `fix/cred-doctor-direct-20261223` (base `main@880dd98`).
Workdir: `/work/bridge`; isolated worktree `/tmp/bridge-cred-doctor-direct-20261223`
(Gate0: hostname `09a68f0adb5b` != `hcss-ecs-47d5`, `/work` present; only the task
branch is pushed).

## 1. Problem

`bridge cred doctor`'s `broker-remote` check only looked for
`url.<broker>.insteadOf=https://github.com/`. Direct-fetch install intentionally
removes that fetch rewrite and writes instead:

* `url.<broker>.pushInsteadOf` for `https://github.com/` + `git@github.com:`;
* `credential.https://github.com.helper = !cred-git-helper --direct`;
* `credential.https://github.com.useHttpPath = true`;
* `BRIDGE_CRED_DIRECT_FETCH=on` in the lane env.

So the old doctor marked a healthy direct lane FAIL.

## 2. Fail-first (old binary, before the fix)

Built `/tmp/bridge-old` from the base, installed the direct form with
`BRIDGE_CRED_DIRECT_FETCH=1 bridge cred install`, then ran the old doctor with a
clean env:

```
$ bridge cred doctor -no-broker          # rc=1
[ok  ] gitconfig  credential.helper = capability helper (required)
[FAIL] broker-remote broker git remote rewrite missing (want url.<broker>/v1/git/git/github/insteadOf=https://github.com/; run: bridge cred refresh-lane) (required)
```

## 3. Fix (`internal/credtools/doctor.go`)

* `brokerRemoteRewriteOK` selects direct grading when
  `BRIDGE_CRED_DIRECT_FETCH` is on **or** the host `--direct` helper is present.
* Direct form is healthy only if:
  * `pushInsteadOf` has both `https://github.com/` and `git@github.com:`;
  * `credential.https://github.com.helper` is exactly `!cred-git-helper --direct`;
  * `credential.https://github.com.useHttpPath` is `true`;
  * no broker fetch `insteadOf=https://github.com/` remains.
* Legacy `insteadOf` form stays **healthy** with a migration hint (both flag on
  and flag off); a partial/mixed direct migration still FAILs.
* `BRIDGE_CRED_DIRECT_FETCH` is read, never written.

## 4. Three forms after the fix (new binary, `env -i`, `-no-broker`)

```
=== direct rc=0
[ok  ] broker-remote direct-fetch rewrite present: pushInsteadOf -> broker, fetch -> https://github.com/, helper --direct (required)

=== old rc=0
[ok  ] broker-remote url.<broker>/v1/git/git/github/insteadOf -> https://github.com/ present (legacy broker fetch; migration: set BRIDGE_CRED_DIRECT_FETCH=on and run: bridge cred install) (required)

=== bad rc=1
[FAIL] broker-remote broker git remote rewrite wrong target (want url.<broker>/v1/git/git/github/insteadOf=https://github.com/; run: bridge cred refresh-lane) (required)
```

## 5. healthz SPA200 (6191)

`02618568` (6191 head) is an **ancestor** of the task base, so nothing was
redone. Existing regressions pass:
`TestDoctorBrokerRejectsSPA200`, `TestDoctorBrokerSkipsSPAThenAcceptsJSON`.

## 6. Tests / build / vet

* `TMPDIR=/tmp go test ./internal/credtools ./internal/credgate ./cmd/bridge` PASS.
* New table tests: `TestDoctorDirectFetchRewriteAccepted`,
  `TestDoctorDirectFetchLegacyFormStillHealthyWithHint`,
  `TestDoctorDirectFetchBrokenFormsFail`,
  `TestDoctorDirectHelperWithoutFlagStillHealthyWithHint`.
* `go build ./...` PASS; `go vet ./...` PASS.

## 7. Registration surface

| Surface | Changed | Note |
|---|---|---|
| registry | no | no new route, entry, capability type or switch |
| env | no | reads existing `BRIDGE_CRED_DIRECT_FETCH`; no new key |
| dual-write | no | gitconfig is read-only in doctor |
| conflict | no | legacy vs direct form is graded, not rewritten |
| schema | no | no DB/schema change |

## 8. New issues

None observed. The legacy form remains healthy by design, so a lane can migrate
later without doctor turning red.

Marker: `CRED-DOCTOR-DIRECT-DONE`

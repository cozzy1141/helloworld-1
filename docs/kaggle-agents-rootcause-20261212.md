# Kaggle agents root-cause investigation (2026-12-12)

- Lane: `investigate/kaggle-agents-rootcause-20261212`
- Repo: `stickland1101/colab-lab`
- Merge target: **beta only** (never main). No deploy, no restart, no control-plane SSH from this lane.
- Baseline: `origin/beta = a5ce9e9` (merge of lane 4657 `fix/kaggle-agents-still-one-20261212`).
- Gate0: hostname `df68e17016da` (not control-plane `hcss-ecs-47d5`), `/work` present,
  `/work/gitcred-stage/.git-credentials` present, `df -h /work` 108G available (>=20G). Pass.
- Isolated clone: `/work/kaggle-agents-rc/repo`; temp only under `/tmp/lane-kaggle-agents-rc/`.
- Deliverable is **report-only**. The remaining breakage is an operational version-skew /
  checkout-alignment problem, not a missing change in beta. No repository code was changed.

## 0. Verdict in one paragraph

The Kaggle controller and the kernel bootstrap are still executing the control-plane local
checkout at `colab-lab-backup-20261207-local` / HEAD `e8c3c39` (plus that checkout's dirty
working tree). That code is older than every Kaggle registration-name fix. In that generation
the controller writes **per-slot** lease `Backend` names (`kaggle-balsercamps`,
`kaggle-balsercamps-2..-5`) while the kernel bootstrap ignores the claim `lease_id` for naming
and starts every `bridge serve` with the **bare default name `kaggle`**. Five tunnels therefore
collide on one relay identity: relay keeps only the last registration, so `agents=1`; every
re-registration replaces the previous tunnel, so the bare-name tunnel flaps and its host
identity/uptime reset minute by minute. The per-slot lease rows have no registration with the
matching name, so relay also emits `FENCE-REJECT name=kaggle-balsercamps... gen=0 token=
current=none`. Lane 4648 fixed diagnostics/provider-status keying and added an opt-in per-slot
flag (default off); lane 4657 made per-slot names automatic for multi-slot accounts. Both are
on beta, but neither is loaded by the running controller, and kernels already pushed keep the
bootstrap copy embedded at push time. Container head `a5ce9e9` therefore has no effect on the
controller or on already-running kernels.

## 1. Why only 1 of 5 executors registers on relay

### 1.1 The running generation has a controller/kernel name mismatch

At the control-plane checkout HEAD `e8c3c39`:

- Controller lease rows are **per-slot**:
  `harness/kaggle_lease.py@e8c3c39:1041` writes
  `"backend": backend_name(account.slug, slot)`, and
  `harness/kaggle_lease.py@e8c3c39:293` defines
  `backend_name(slug, slot) = kaggle-<slug>[-<slot+1>]`.
- The kernel bootstrap has **no claim-name derivation at all**:
  `kaggle/bootstrap.py@e8c3c39:63` is `NAME = os.environ.get("BRIDGE_NAME", "kaggle")`,
  and `kaggle/bootstrap.py@e8c3c39:802` passes exactly `-name NAME` to `bridge serve`.
- The dataset claim does contain `lease_id`
  (`harness/kaggle_lease.py@e8c3c39:574-581`), but the old bootstrap's claim parser only returns
  relay fields and never turns `lease_id` into a name
  (`kaggle/bootstrap.py@e8c3c39:212-219`).
- The old bootstrap also does **not** export the claim lease id to `serve`; it exports only a
  local runtime id (`kaggle/bootstrap.py@e8c3c39:814`).

Result: lease file says five different backends, but all five kernels register as the same
literal `kaggle`. Naming, fencing and tunnel identity all key off that name, so the five slots
cannot be five relay agents.

The same checkout at `e8c3c39` predates the five Kaggle relay policy templates: they were
added by `36d0c1e` (`git ls-tree e8c3c39 harness/relay-backends/` contains only colab-a..f).
If the control plane currently has `kaggle-balsercamps{,-2..-5}` policies, they were installed
from newer code or by hand, not from `e8c3c39`. That discrepancy is itself evidence that the
running checkout/process and files on disk need to be audited (section 4).

### 1.2 Relay identity is the registration name, so same name = replacement

Relay's implementation is in the **bridge** repository, not in colab-lab. This repo only
records the verified behavior:

- `reports/kaggle-register-name-fix-20261210.md:25-27` cites
  `bridge/internal/relay/relay.go:185` (`allowedName`) and `:994` (same-name registration
  replaces the old tunnel and logs `REGISTER-REPLACED`).
- Current beta documents the same invariant in
  `harness/kaggle_lease.py:283-285` and `:1227-1229`: five slots sharing bare `kaggle`
  can only leave one agent; every reconnect replaces the previous tunnel.
- The five slot policies are explicit in `harness/relay-backends/`:
  `kaggle-balsercamps` -> 19018, `-2` -> 19020, `-3` -> 19021, `-4` -> 19022,
  `-5` -> 19023 (all `kind=kaggle`, relay 18882).

Thus the observed `agents=1` is not "only one kernel reached relay"; it is "five kernels reached
relay under one identity, and replacement kept only one".

### 1.3 `FENCE-REJECT ... gen=0 token= current=none` is the name/lease divergence fingerprint

The fence implementation is also in bridge (not in this repo;
`reports/kaggle-register-name-fix-20261210.md:57-63` cites `verifyLeaseInFiles`,
`leaseBackedName`, and the tightened `Backend==name && ID==lease` check). Within colab-lab the
only observable facts are:

- The per-slot lease entries exist (`backend=kaggle-balsercamps...`), but no tunnel registered
  under those names in the running generation.
- The old bootstrap exports a synthetic runtime id, not the claim lease id
  (`bootstrap.py@e8c3c39:814`), so the registration cannot present the lease identity/gen/token
  that a strict per-slot fence expects.
- The bare `kaggle` registration survives only through the legacy shared-name allowance
  described in `reports/kaggle-register-name-fix-20261210.md:76`; it is not a valid per-slot
  binding.

So `FENCE-REJECT name=kaggle-balsercamps... gen=0 token= current=none` means: relay has a
lease-backed name but no matching current tunnel for it. `gen=0` / empty `token` indicate the
old registration carries no usable lease generation/fence credential. The exact bridge-side
fence semantics are an open unknown (section 7), because the bridge source/binary is not in
this lane.

## 2. Why the bare-name `kaggle` tunnel flaps

At `e8c3c39`, all five kernels use the same `-name kaggle`
(`kaggle/bootstrap.py@e8c3c39:63,802`). Relay treats a new registration with an existing name
as a replacement (`reports/kaggle-register-name-fix-20261210.md:25-27`). Every kernel
reconnect, serve restart, or successor push closes the previous tunnel and creates a new one.
The observable is exactly:

- only one agent at any instant;
- tunnel uptime resets (0s, 11s, ...);
- host identity flips (`a68e7d0dd784` <-> `63620c527f2c` in the field notes);
- 19020 `/v1/health` can still return 200, because it only reports whichever tunnel currently
  holds the name, not that all five slots are healthy.

A second historical variant makes the same failure: `0c7d961`
("register first-class pool kernels as bare kaggle") deliberately mapped first-class leases to
bare `kaggle` on both controller and bootstrap for a single-backend 19020 deployment. On a
`max_concurrent=5` account that makes the collision structural
(`harness/kaggle_lease.py:373-397`, `kaggle/bootstrap.py:78-107` in current beta). Lane 4657
reverses that for multi-slot accounts via an explicit per-slot claim name; that code is not
running yet.

## 3. What 4648 and 4657 changed, and what must run to benefit

| Lane | Commit / beta merge | Files | Effect | What is required to benefit |
|---|---|---|---|---|
| 4648 | `0050b52`, merged via `4974f75` (first parent) | `harness/provider_status.py`, `harness/kaggle_lease.py`, `kaggle/bootstrap.py` | Per-lease/slot provider tracking (`provider_status.py:392-403`, `:432-500`), health-event throttling (`:84-88`), optional `KAGGLE_PER_SLOT_REGISTER_NAMES` (default **false**), claim `register_name` plumbing, dial/serve evidence, bounded retry, permanent-fence no-retry | Controller and kernel bootstrap must both be >= `0050b52`, **and** the controller must set `KAGGLE_PER_SLOT_REGISTER_NAMES=1` (otherwise it still sends bare `kaggle`). This lane did not set it. |
| 4657 | `f8db450`, merged at **`a5ce9e9`** | `harness/kaggle_lease.py`, `kaggle/bootstrap.py`, tests, report | `per_slot_register_names` becomes tri-state auto (`kaggle_lease.py:286-306`); `_register_name_for` returns `kaggle-<slug>[-N]` when account `max_concurrent>1` (`:1220-1236`); lease row `Backend` becomes the same value (`:1327`); claim carries `register_name` (`:705-719`, `:1271`); bootstrap prefers claim name (`bootstrap.py:336-362`, `:688-690`); SHARED/DIVERGE evidence (`:383-416`); permanent fence rejection is not retried (`:1311-1344`) | Controller must run **>= `f8db450`/`a5ce9e9`**, and the bootstrap it copies into each new kernel must be the same version. No env flag is needed with `harness/kaggle-accounts.json` `balsercamps.max_concurrent=5`. Already-running kernels keep their old bootstrap; they must be replaced/drained. |

Important coupling, demonstrated from the current beta code:

```
controller new (>= f8db450) + bootstrap new  -> per-slot names (claim register_name)
controller new + bootstrap old (e8c3c39)     -> old bootstrap ignores claim name -> bare kaggle
controller old (e8c3c39) + bootstrap new     -> claim has no register_name; lease_id fallback is bare kaggle
controller old + bootstrap old               -> per-slot lease vs bare kernel (current failure)
```

The fallback is intentionally bare in current beta:
`harness/kaggle_lease.py:380-397` and `kaggle/bootstrap.py:85-107` return
`_FIRST_CLASS_REGISTER_NAME = "kaggle"` for first-class lease ids. Therefore partial upgrades
do **not** fix registration; both sides must be aligned and the new controller must be the one
that writes the claim.

`provider_status.py` (4648) only fixes health-event collapse/noise; it does **not** make more
than one executor register. The 5-name composition comes from `kaggle_lease.py` + bootstrap in
4657.

## 4. Dirty local checkout: what matters, and what the main session must check

### 4.1 What history already proves

- `e8c3c39` is HEAD of local branch `colab-lab-backup-20261207-local`; its merge-base with beta
  is `2d9e779`, so it is a divergent Dec 7 backup, not a beta ancestor. Its commit message only
  records the account-JSON gitignore change.
- It predates every relevant fix:
  `36d0c1e` (per-lease unique names + five slot policies), `0c7d961` (bare-kaggle change),
  `0050b52` (4648), `f8db450` (4657).
- Diff `e8c3c39..origin/beta` for the relevant surface is large:
  `harness/kaggle_lease.py` 622 changed lines, `kaggle/bootstrap.py` 563,
  `harness/provider_status.py` 200, five new `harness/relay-backends/kaggle-*.json`
  (1,385 insertions / 170 deletions across these 9 files), and the associated tests.
  Aligning to beta is not a one-file copy.
- The 2026-12-11 report noted the control-plane local checkout had **27 uncommitted changes**
  (`reports/kaggle-register-name-fix-20261211.md:12`). Their contents are unknown to this lane.

Consequently, "HEAD was e8c3c39" alone does **not** identify the running code. The running
process may be older than, equal to, or a hand-patched mix of later commits.

### 4.2 Files whose dirty changes would change the diagnosis

Highest impact, in order:

1. `kaggle/bootstrap.py` — the exact kernel-side name resolution and whether it sends
   `BRIDGE_LEASE_ID`, claim name, dial evidence and permanent-fence handling.
2. `harness/kaggle_lease.py` — lease `Backend` source, per-slot decision, claim `register_name`,
   controller state paths/TTLs.
3. `harness/relay-backends/*.json` — the actual five per-slot names/ports and whether a legacy
   `kaggle` policy still exists.
4. `harness/provider_status.py` — per-lease vs per-name health events (4648).
5. `harness/kaggle-accounts.json` — `max_concurrent`, enabled account, token path. Note this
   file is path-only and was historically kept out of the index.
6. `harness/relay_policy.py` and `harness/keepalive.sh` — which checkout installs policies into
   `~/.config/bridge/executors` and whether reconciliation runs from the stale root.
7. `docker/entrypoint.sh`, `.cnb.yml`, `executor.yaml` — controller launch command, cwd, env
   (`KAGGLE_PER_SLOT_REGISTER_NAMES`, `KAGGLE_BOOTSTRAP`, `BRIDGE_NAME`, state dirs).
8. `harness/claim.py` / claim service config — nonce TTL/state if controllers were duplicated.

### 4.3 Mandatory control-plane checks before aligning anything

Run these on the control plane (main session; this lane must not):

```bash
# 1. Identify the live controller, its cwd, start time and environment.
ps -eo pid,lstart,cmd | grep -E 'kaggle_lease|kaggle-controller' | grep -v grep
pid=<controller-pid>
readlink -f /proc/$pid/cwd
tr '\0' '\n' </proc/$pid/environ | grep -E 'KAGGLE|BRIDGE_' | sed 's/=.*/=<set>/'

# 2. Record the checkout exactly; back up ALL dirty/untracked work before any switch/reset.
git -C /home/collin/colab-lab rev-parse HEAD
git -C /home/collin/colab-lab status --porcelain=v2
git -C /home/collin/colab-lab diff > /root/colab-lab-dirty-$(date +%s).patch
git -C /home/collin/colab-lab ls-files --others --exclude-standard \
  | tar -czf /root/colab-lab-untracked-$(date +%s).tgz -T -

# 3. Compare the files that decide this bug to beta, not just HEAD.
for f in kaggle/bootstrap.py harness/kaggle_lease.py harness/provider_status.py \
         harness/kaggle-accounts.json harness/relay_policy.py harness/keepalive.sh; do
  printf '%s local=%s beta=%s\n' "$f" \
    "$(sha256sum /home/collin/colab-lab/$f | cut -d' ' -f1)" \
    "$(git -C /home/collin/colab-lab show origin/beta:$f | sha256sum | cut -d' ' -f1)"
done
git -C /home/collin/colab-lab diff origin/beta -- kaggle/bootstrap.py \
  harness/kaggle_lease.py harness/provider_status.py harness/relay-backends

# 4. Confirm which bootstrap the controller will copy into new kernels.
grep -n 'DEFAULT_BOOTSTRAP' /home/collin/colab-lab/harness/kaggle_lease.py
# and confirm the installed policies and their mtimes.
ls -l ~/.config/bridge/executors/ | grep kaggle
for f in ~/.config/bridge/executors/kaggle-*.json; do
  python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(sys.argv[1],d.get("name"),d.get("listen"))' "$f"
done

# 5. Read actual kernel evidence, not just relay health.
#    Kernel logs should show __KAGGLE_REGISTER__ / __KAGGLE_REGISTER_EVIDENCE__ /
#    __KAGGLE_REGISTER_SHARED__ / __KAGGLE_DIAL__ for each slot.
```

Decision rule after the audit:

- If the dirty checkout already contains post-`e8c3c39` Kaggle name logic, preserve it (do not
  blindly reset) and reconcile only the differing Kaggle files to `a5ce9e9`.
- If it is genuinely pre-fix, treat it as a hard version skew: align the controller checkout and
  the bootstrap copy to `a5ce9e9` (or a deploy branch descended from it).
- In either case, verify the relay policy directory actually contains the five per-slot policies
  and that the running relay binary supports lease-backed names.

## 5. Exact solution steps (for the main session; not executed here)

Order matters: **backup -> align code -> align relay policies -> stop/start controller -> rolling
kernel replacement -> verify**. Do not skip to kernel restart before code/policies are correct.

### Phase 0 — Freeze and back up (control plane)

1. Record controller PID/cwd/cmdline/env, `git status`, dirty patch, untracked archive, hashes
   (section 4.3). Also snapshot `~/.config/bridge/executors/` and the relay policy directory.
2. Record `curl -s http://127.0.0.1:18882/v1/agents` and current 19018/19020-19023 health/host
   identities as the pre-change baseline.
3. Do not stop kernels yet; they are the current capacity.

### Phase 1 — Align controller + bootstrap to beta `a5ce9e9`

Preferred: a clean worktree, so the old dirty tree remains available for diff/rollback.

```bash
git -C /home/collin/colab-lab fetch origin beta
git -C /home/collin/colab-lab worktree add /home/collin/colab-lab-beta origin/beta
# Verify the exact files the controller and builder use:
sha256sum /home/collin/colab-lab-beta/kaggle/bootstrap.py \
          /home/collin/colab-lab-beta/harness/kaggle_lease.py \
          /home/collin/colab-lab-beta/harness/provider_status.py
```

Then point the controller service/entrypoint at `/home/collin/colab-lab-beta`, or do an in-place
`git switch -C deploy/kaggle-agents-align-20261212 origin/beta` **after** the Phase 0 backup.
Ensure `DEFAULT_BOOTSTRAP` resolves inside the same checkout (`kaggle_lease.py:99`) and that
`keepalive.sh`/`relay_policy.py` also run from that root. Do not set `BRIDGE_NAME` and do not set
`KAGGLE_PER_SLOT_REGISTER_NAMES=0`; with `max_concurrent=5`, leaving it unset gives automatic
per-slot names (`kaggle_lease.py:286-306`).

### Phase 2 — Install/verify relay policies before new names appear

1. Reconcile the five templates from the aligned checkout:
   `kaggle-balsercamps` (19018), `-2` (19020), `-3` (19021), `-4` (19022), `-5` (19023),
   all `kind=kaggle`, relay 18882.
2. Confirm the relay loaded them (agents/backends view and policy mtimes). If the relay binary
   predates the 2026-12-10 lease-backed-name changes, new per-slot names may be rejected as
   `name_not_allowed`; in that case stop and update the bridge/relay first. Do **not** work
   around it by forcing bare names, because that recreates `agents=1`.
3. Keep any legacy `kaggle` policy until old bare kernels are gone (the 12-10 migration plan
   requires observing old-name traffic reach zero before removing it).

### Phase 3 — Restart controller, then replace kernels one slot at a time

1. Stop the old controller process cleanly. Confirm only one controller is running.
2. Start the controller from the aligned checkout. Confirm startup log shows
   `name_mode=slot` and that new leases get `backend=kaggle-balsercamps[-N]`.
3. Do **not** mass-delete all kernels. For each slot, retire one old kernel
   (`harness/kaggle_lease.py stop --id <ref>`, or let it drain) and let the controller start the
   successor in that slot. Verify the new kernel log shows
   `__KAGGLE_REGISTER__ name=kaggle-balsercamps-N` and
   `__KAGGLE_REGISTER_EVIDENCE__ ... name_source=claim`.
4. Continue slot by slot, keeping at least the capacity you need. This avoids burning the
   10 starts/day budget and avoids a queue cliff. The old bare-name kernels will keep causing
   replacements until they are all gone; that is expected during the migration.
5. If the 5 slots are not all needed immediately, two correctly-named slots are enough to prove
   `agents>=2`; migrate the rest on the normal drain/12h cycle.

### Rollback

Rollback triggers: controller crash loop, no relay agents after ~10 minutes, persistent
`FENCE-REJECT` for correct names, or an unexpected starts-budget burn.

1. Stop the new controller.
2. Point the service back to the old checkout/commit (or the previously recorded path). Restart
   the old controller.
3. Restore the Phase 0 policy-directory snapshot (including the legacy `kaggle` policy) and
   reload relay. This is required if Phase 2 removed a policy the old kernels still need.
4. Leave already-started kernels alone unless they are failing; do not delete them during
   rollback. The old controller can adopt/observe them.
5. Keep the dirty patch and untracked archive until the new controller has run successfully for
   at least one full session window.

## 6. Verification plan (acceptance)

Do not declare success on `19020 /v1/health = 200` alone; that only proves one tunnel holder.

### 6.1 Relay composition

- `curl -s http://127.0.0.1:18882/v1/agents` returns `agents >= 2`, and the names are **distinct**
  members of `{kaggle-balsercamps, kaggle-balsercamps-2, ..., kaggle-balsercamps-5}` (ideally all
  5 after migration).
- Each name is bound to its own policy port: 19018 / 19020 / 19021 / 19022 / 19023. No two
  slots share a name.
- No `REGISTER-REPLACED name=kaggle` events for migrated slots. No `FENCE-REJECT ... current=none`
  for a name that has an agent. `BACKEND ... 空载` may remain only for slots not yet migrated.

### 6.2 Tunnel stability window

- Observe for at least **30 continuous minutes** after the first two per-slot agents appear.
- For each registered slot: `/v1/health` on its port returns 200, host identity stays constant,
  and tunnel uptime is monotonic (no reset).
- Health/uptime checks at 1-minute intervals; a single host flip or uptime reset fails the
  window and requires reading the relay replacement/fence log.

### 6.3 Real lane, not just health

- Dispatch one real lane to the Kaggle backend and confirm `CONNECT` and `turn_end` in the
  executor/session logs, plus a non-empty result. A health probe alone is not acceptance.
- Confirm the controller `kaggle-lease status` shows the expected active leases with per-slot
  `backend` values and `name_mode=slot` in `started` lines.
- Confirm `kaggle-controller.log` health events can be read per `instance_id` and are no longer
  a per-tick `health_ok=False` flood (4648 behavior); no `register_name_collision` for the
  intended per-slot set.

## 7. Risks and open unknowns

### Risks

- **Bridge/relay fence is not in this repo.** Per-slot names may still be fenced if the relay
  requires a generation/token that `serve` does not send. This lane cannot verify or change that;
  the bridge lane must confirm it. Do not invent fence env vars in colab-lab.
- **Relay policy/version skew.** New names require the five policies and a relay that supports
  lease-backed names. Missing either turns the fix into `name_not_allowed`/`FENCE-REJECT`.
- **Partial upgrade is not a fix.** New controller + old bootstrap, or old controller + new
  bootstrap, both fall back to bare `kaggle` (proved by the current code paths in section 3).
- **In-flight kernels cannot be renamed.** They keep the bootstrap embedded at push time. A
  mixed bare/per-slot population is expected until rolling replacement completes.
- **Dirty checkout loss.** Resetting `/home/collin/colab-lab` without the Phase 0 backup can
  destroy 27 uncommitted changes, including local operational fixes not on beta.
- **Large alignment diff.** `e8c3c39..beta` changes hundreds of lines in the Kaggle controller
  and bootstrap. If a full beta alignment is too broad operationally, a minimal deploy branch
  containing only the Kaggle files + tests may be preferable, but it must still preserve the
  claim-name/lease-backend contract and be tested as a set.
- **Budget/queue.** Rolling replacements consume the 10 starts/day budget; Kaggle batch queue can
  be hours. Do not restart all slots at once.
- **Env overrides.** `BRIDGE_NAME` (highest priority) or `KAGGLE_PER_SLOT_REGISTER_NAMES=0`
  defeats the fix. Ensure neither is set in the controller service environment.
- **Health as a proxy.** `19020` 200 and "free 2" do not prove five agents; only the distinct
  agent names + per-port health + real lane do.

### Open unknowns for the main session

1. The exact 27 uncommitted changes in the control-plane checkout, and whether they contain a
   partial or complete later Kaggle fix.
2. The actual code version of the **running** controller process (process start time vs file
   mtimes; `/proc/<pid>/cwd`; imported module hashes).
3. The relay/fence implementation, its generation/token requirements, and the deployed bridge
   version. `reports/kaggle-register-name-fix-20261210.md` is the only repo-side evidence.
4. Which code installed the currently present `kaggle-balsercamps{,-2..-5}` policies, and whether
   a legacy `kaggle` policy still exists.
5. The bootstrap version embedded in each of the five live kernels (push-time snapshot), which
   determines whether each current kernel is a bare-name or per-slot registrant.
6. Whether the `balsercamps` token is still valid and whether the remaining daily starts budget
   is sufficient for a rolling 5-slot migration.

## 8. Evidence appendix

### 8.1 Targeted tests on this branch (offline, no network)

```
python3 -m pytest -q tests/test_kaggle_lease.py \
  tests/test_kaggle_bootstrap_register_wiring.py \
  tests/test_provider_status_tracking.py
# 111 passed in 7.25s
```

These lock the current beta contract: multi-slot account -> five distinct per-slot names and
claim `register_name`; single-slot account -> bare `kaggle`; permanent fence reject -> one
attempt; provider status keyed by `instance_id`.

### 8.2 Direct code probe (current beta)

```
per_slot_register_names default = None
per_slot_names_for(max_concurrent=5) = True
per_slot_names_for(max_concurrent=1) = False
slot=0 lease_id=balsercamps/bridge-kaggle-balsercamps-1-... derived=kaggle per_slot=kaggle-balsercamps
slot=1 lease_id=balsercamps/bridge-kaggle-balsercamps-2-... derived=kaggle per_slot=kaggle-balsercamps-2
slot=2 lease_id=balsercamps/bridge-kaggle-balsercamps-3-... derived=kaggle per_slot=kaggle-balsercamps-3
slot=3 lease_id=balsercamps/bridge-kaggle-balsercamps-4-... derived=kaggle per_slot=kaggle-balsercamps-4
slot=4 lease_id=balsercamps/bridge-kaggle-balsercamps-5-... derived=kaggle per_slot=kaggle-balsercamps-5
bootstrap register_name_from_claim(no explicit) = ('kaggle', 'claim')
bootstrap register_name_from_claim(explicit slot3) = ('kaggle-balsercamps-4', 'claim')
```

The last two lines are the coupling proof: without the controller's explicit claim name, even a
new bootstrap falls back to bare `kaggle`.

### 8.3 Key file:line index

- Old generation (control-plane checkout):
  `harness/kaggle_lease.py@e8c3c39:293,1041`;
  `kaggle/bootstrap.py@e8c3c39:63,212-219,574-581,802,814`.
- Current beta controller:
  `harness/kaggle_lease.py:99` (bootstrap path),
  `:280-306` (auto per-slot), `:368-403` (bare fallback),
  `:705-719` (claim register_name), `:1220-1236` (slot resolver),
  `:1259`/`:1271` (claim build), `:1327` (lease Backend = register name).
- Current beta bootstrap:
  `kaggle/bootstrap.py:66-107` (default/mirror/fallback),
  `:336-362` (priority), `:383-416` (evidence),
  `:678-690` (claim register_name), `:1245-1272` (`-name`/lease id),
  `:1311-1344` (permanent reject no-retry).
- Provider status (4648): `harness/provider_status.py:84-88,392-403,432-500`.
- Relay policies: `harness/relay-backends/kaggle-balsercamps{,-2..-5}.json`.
- Bridge-side citations (not source in this repo):
  `reports/kaggle-register-name-fix-20261210.md:25-27,57-63,76`.
- Prior lane reports: `reports/kaggle-executor-dialin-20261212.md` (4648),
  `reports/kaggle-agents-still-one-20261212.md` (4657).

KAGGLE-AGENTS-ROOTCAUSE-20261212-DONE

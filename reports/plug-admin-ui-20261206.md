# plug-admin-ui-20261206 — colab-lab admin UI 与状态发布「随接随显示」泛用适配

Status: SKELETON (Gate0 done, implementation pending)
Branch: feat/plug-admin-ui-20261206 (based on origin/main)
Remote (explicit): https://github.com/stickland1101/colab-lab.git

## Gate0

- Step 1: `mkdir -p ~/.config/git && cp /work/credstage/credentials ~/.config/git/credentials && chmod 600`
  — literal `/work/credstage/credentials` does not exist in this environment; the
  permitted alternative source `/work/credstage/.config/git/credentials`
  (same content as `/work/credstage/.git-credentials`) was copied to
  `~/.config/git/credentials` (`/tmp/.config/git/credentials`, mode 600).
- Step 2: `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` → rc=0,
  `e9ddb0344b171b4ec28da9832e532eac30a8bdcc HEAD`.
- Step 3: cloned explicit URL to `/work/colab-lab-plug-admin-ui-20261206`,
  branch `feat/plug-admin-ui-20261206` from `origin/main`; this skeleton commit
  is pushed first and verified with `ls-remote` before code changes.

## Frozen contract (shared with bridge UI lane; not to be changed unilaterally)

- Provider status JSON:
  `{provider, kind: resident|leased, updated_at, backends:[{name, state, health_ok, load, mem_pct, sessions:{active,max}, lease:{role,remaining_s,expires_at}|null, balance:{amount,currency,runway_h}|null, region, size, instance_id}], events:[{ts,event,backend,detail}]}`.
  Admin pools API aggregates all provider statuses (leased controllers and
  resident provisioners publish in the same format). Legacy three-pool fields
  kept as a compatibility mapping for one version; retirement plan noted here.
- Log fields: `{ts,level,provider,backend,kind,event,session_id?,msg}`,
  `event ∈ onboard|register|health|drain|migrate|offboard|error|info`.
  Controllers and provisioners cover lifecycle points.

## TODO

- [ ] Audit admin UI / pools API provider hardcoding points (list below, filled in).
- [ ] Discovery rendering (leased pool area + resident area, generalized budget bar).
- [ ] Unified status publishing (atomic write, heartbeat, stale >120s → degraded, event stream).
- [ ] Fixture acceptance (prized resident + kaggle leased + acme leased; screenshots; removal disappears; 390px).
- [ ] Tests: pytest symmetric difference vs sync baseline = 0; aggregation/stale/compat unit tests; grep gate.
- [ ] Final remote head sha recorded here.

Completion marker (on completion): PLUG-ADMIN-UI-DONE

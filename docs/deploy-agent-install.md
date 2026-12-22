# Deploy agent host installer and escape hatch

The deploy agent runs outside the containers on the host as a systemd *user*
unit (`deploy/systemd/bridge-deploy-agent.service`). Its real entrypoint is:

```text
/usr/bin/python3 <repo>/deploy/deploy_agent.py serve
```

`serve` polls `bridge.db` (`idempotency_keys` scope `deploy_ready`) and claims
`DEPLOY_READY` requests before running the declarative host/container converge.
It is not a `--help`/subcommand self-test.

## Install (deployment-time only)

The authoring lane does **not** install or enable this unit on the control
plane. The main session/keeper runs the idempotent installer during deployment:

```bash
bash deploy/systemd/install-deploy-agent.sh --dry-run
bash deploy/systemd/install-deploy-agent.sh            # install if missing
bash deploy/systemd/install-deploy-agent.sh --status   # 0 installed / 1 missing / 3 conflict
bash deploy/systemd/install-deploy-agent.sh --check
```

Behaviour contract:

- unit already installed and byte-identical to the rendered source: **silent**,
  rc `0` (systemd reload/enable/start is a no-op if already active);
- unit missing: atomically install to `~/.config/systemd/user/bridge-deploy-agent.service`;
- env file missing: atomically create `~/.config/bridge/deploy-agent.env`
  (0600) from `deploy/systemd/deploy-agent.env.example`;
- target exists with different content (broken/outdated managed unit or a
  foreign file) or the env file has non-0600/0400 permissions: **error rc 3,
  never overwritten**.

Production defaults in the unit and env example keep auto-claim OFF:

```text
PIPELINE_ENABLED=0
BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=0
```

Manual trigger (`deploy_agent.py trigger --sha ...`) remains available while
auto-claim is off. After keeper review, enabling auto-claim requires an explicit
truthy value in the 0600 env override (`PIPELINE_ENABLED=1` or
`BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=1`); unset/blank `PIPELINE_ENABLED` leaves the
kill switch inactive (`pipeline_enabled=true`) but auto-claim still needs one of
those truthy values.

## Escape hatch / kill switch

- Set `PIPELINE_ENABLED=0` (or `false/no/off`) in the env override and restart:
  auto claim/deploy stops immediately; pending `DEPLOY_READY` requests stay in
  `bridge.db` untouched; manual trigger/operations still work.
- `BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=0` alone also blocks auto-claim when
  `PIPELINE_ENABLED` is unset.
- `BRIDGE_DEPLOY_AGENT_ESCAPE_HATCH=1` (or `--escape-hatch`) bypasses pre-deploy
  gates with an audited reason; it is not a replacement for the kill switch and
  must be recorded in audit/meta (`escape_hatch_used`).

## Rollback / uninstall

```bash
bash deploy/systemd/install-deploy-agent.sh --uninstall   # refuses foreign unit
# optional: --purge-env removes ~/.config/bridge/deploy-agent.env as well
systemctl --user disable --now bridge-deploy-agent.service
# full manual rollback if the installer is unavailable:
rm -f ~/.config/systemd/user/bridge-deploy-agent.service
systemctl --user daemon-reload
# env override is operator-owned and kept unless --purge-env
```

`--uninstall` removes the unit only when it matches the rendered source; a
foreign or modified unit is refused (rc 3) without deletion.

## Cold-start smoke (empty HOME)

```bash
tmp=$(mktemp -d)
HOME="$tmp" bash deploy/systemd/install-deploy-agent.sh --dry-run
HOME="$tmp" bash deploy/systemd/install-deploy-agent.sh --no-systemctl
HOME="$tmp" bash deploy/systemd/install-deploy-agent.sh --no-systemctl   # silent
HOME="$tmp" bash deploy/systemd/install-deploy-agent.sh --status --no-systemctl
test -f "$tmp/.config/systemd/user/bridge-deploy-agent.service"
test "$(stat -c %a "$tmp/.config/bridge/deploy-agent.env")" = 600
```

Real Docker execution cannot be claimed on hosts without a Docker binary; the
smoke script fails closed with `DEPLOY-AGENT-DOCKER-SMOKE=UNKNOWN ...` rc=2.

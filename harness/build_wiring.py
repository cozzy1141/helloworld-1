"""Control-plane wiring: build leases beside session leases.

True-tree home: harness/build_wiring.py. Two insertion surfaces only:
- BootstrapRouter: executor_lease picks the cell renderer by lease kind.
  The session renderer (provider_bootstrap) is injected and called with
  its spec object unchanged; this module never reimplements it.
- make_rotation_snapshot: pure DTO translation for the single tick
  owner, harness.build_rotation.rotation_adapter.RotationTickAdapter.
  This module derives no desired/deficit and holds no create budget:
  desired derivation lives in harness.build_rotation.desired and the
  shared create budget in harness.build_rotation.create_budget (C1
  single-owner ruling; the former a-side plan()/ledger/budget classes
  are deleted, not aliased).
"""
from harness.build_bootstrap import WiringError, render_build_cell
from harness.build_lease import LeaseKind
from harness.kinds import normalize_kind

# Canonical vocabulary is session/build on both sides (C2 landed:
# the adapter account side is renamed too). Legacy kind tags enter
# only through kinds.normalize_kind alias normalization.


class BootstrapRouter:
    def __init__(self, session_renderer, lease_source=None,
                 toolchain_source=None):
        self._session_renderer = session_renderer
        self._lease_source = lease_source
        # Optional override for where the embedded d ensure_toolchain
        # source is read from; None = build_toolchain leaf in-tree.
        self._toolchain_source = toolchain_source

    def render(self, kind, spec):
        if kind is LeaseKind.SESSION or kind == LeaseKind.SESSION.value:
            return self._session_renderer(spec)
        if kind is LeaseKind.BUILD or kind == LeaseKind.BUILD.value:
            return render_build_cell(spec, lease_source=self._lease_source,
                                     toolchain_source=self._toolchain_source)
        raise WiringError(f'unknown lease kind: {kind!r}')


def count_by_kind(leases):
    """Split active leases by kind tag. Untagged leases predate build
    leases and are session leases; the legacy kind tag is an
    entry alias for session (C2); other unknown tags are an error,
    not a silent session count. Reporting/label check only: never a
    tick decision input (the adapter accounts leases itself)."""
    counts = {k.value: 0 for k in LeaseKind}
    for lease in leases:
        raw = lease.get('kind') or LeaseKind.SESSION.value
        kind = normalize_kind(raw)
        if kind is None:
            raise WiringError(f"unknown lease kind tag: {raw!r}")
        counts[kind] += 1
    return counts


def _account(kind):
    # Unknown kinds pass through verbatim: the adapter freezes the
    # affected account as UNKNOWN instead of this DTO guessing.
    return normalize_kind(kind) or kind


def make_rotation_snapshot(leases=None, demand=None, queue=None,
                           session_min=None, min_build=None,
                           desired_session=None, desired_build=None):
    """Assemble one same-generation snapshot for RotationTickAdapter.

    Pure field translation, zero derivation: no desired/deficit is
    computed here and no ids are invented. ``leases`` entries are
    {id, kind|role, state} (untagged = session); ``demand`` entries
    {id, kind, state} are work waiting for a lease; ``queue`` entries
    {id, kind} are create requests already queued (coverage). Any of
    leases/demand/queue left as None is omitted from the snapshot so
    the adapter marks it UNKNOWN (missing is never filled with 0 or
    an empty list); pass [] only for a measured empty. Floor/desired
    values pass through untouched for the adapter to validate.
    """
    snapshot = {}
    if session_min is not None:
        snapshot['min_session'] = session_min
    if min_build is not None:
        snapshot['min_build'] = min_build
    if desired_session is not None:
        snapshot['desired_session'] = desired_session
    if desired_build is not None:
        snapshot['desired_build'] = desired_build
    if leases is not None:
        snapshot['leases'] = [
            {'id': lease.get('id'),
             'role': _account(lease.get('role') or lease.get('kind')
                              or LeaseKind.SESSION.value),
             'state': lease.get('state')}
            if isinstance(lease, dict) else lease
            for lease in leases]
    if demand is not None:
        snapshot['demand'] = [
            {k: (_account(v) if k == 'kind' else v)
             for k, v in entry.items() if k in ('id', 'kind', 'state')}
            if isinstance(entry, dict) else entry
            for entry in demand]
    if queue is not None:
        snapshot['queue'] = [
            {k: (_account(v) if k == 'kind' else v)
             for k, v in entry.items() if k in ('id', 'kind')}
            if isinstance(entry, dict) else entry
            for entry in queue]
    return snapshot

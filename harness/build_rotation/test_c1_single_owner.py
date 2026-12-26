#!/usr/bin/env python3
"""C1 single-owner tests: tick owner = RotationTickAdapter, budget
definition = harness.build_rotation.create_budget, desired derivation
= harness.build_rotation.desired. The deleted a-side classes must stay
deleted (no alias, no second ledger). Pure stdlib unittest.

Forbidden names are built by concatenation so this file itself does not
trip the static single-owner gate it exercises.
"""
import ast
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT))

from harness import build_lease, build_wiring  # noqa: E402
from harness.build_rotation.create_budget import SharedCreateBudget  # noqa: E402
from harness.build_rotation.rotation_adapter import RotationTickAdapter  # noqa: E402
from harness.build_wiring import count_by_kind, make_rotation_snapshot  # noqa: E402

NOW = 1_800_000_000.0
FORBIDDEN = ('Rotation' + 'BuildInput', 'Desired' + 'Ledger')


class RecordingController:
    def __init__(self, reply=None):
        self.calls = []
        self.reply = reply

    def ensure(self, kind, count):
        self.calls.append((kind, count))
        return count if self.reply is None else self.reply


def adapter(controller=None, **budget_kw):
    budget_kw.setdefault('max_creates_per_window', 6)
    budget = SharedCreateBudget(clock=lambda: NOW, **budget_kw)
    return RotationTickAdapter(controller=controller, budget=budget,
                               clock=lambda: NOW)


def snap(**over):
    base = dict(leases=[], demand=[], queue=[], session_min=2)
    base.update(over)
    return make_rotation_snapshot(**base)


class SingleOwnerStaticTests(unittest.TestCase):
    def _trees(self):
        for path in sorted((ROOT / 'harness').rglob('*.py')):
            yield path, ast.parse(path.read_text(encoding='utf-8'))

    def _rotation_trees(self):
        paths = [ROOT / 'harness/build_wiring.py',
                 ROOT / 'harness/build_lease.py']
        paths += sorted((ROOT / 'harness/build_rotation').glob('*.py'))
        for path in paths:
            if path.exists() and not path.name.startswith('test_'):
                yield path, ast.parse(path.read_text(encoding='utf-8'))

    def test_budget_and_adapter_defined_exactly_once(self):
        defs = {}
        for path, tree in self._trees():
            rel = str(path.relative_to(ROOT))
            for node in ast.walk(tree):
                if isinstance(node, ast.ClassDef):
                    defs.setdefault(node.name, []).append(rel)
        tick_methods = []
        for path, tree in self._rotation_trees():
            rel = str(path.relative_to(ROOT))
            for node in ast.walk(tree):
                if isinstance(node, ast.ClassDef):
                    for item in node.body:
                        if isinstance(item, ast.FunctionDef) \
                                and item.name == 'tick':
                            tick_methods.append((rel, node.name))
        self.assertEqual(defs.get('SharedCreateBudget'),
                         ['harness/build_rotation/create_budget.py'])
        self.assertEqual(defs.get('RotationTickAdapter'),
                         ['harness/build_rotation/rotation_adapter.py'])
        self.assertEqual(tick_methods,
                         [('harness/build_rotation/rotation_adapter.py',
                           'RotationTickAdapter')])
        for name in FORBIDDEN:
            self.assertNotIn(name, defs)

    def test_no_forbidden_references_or_plan_calls(self):
        for path, tree in self._rotation_trees():
            rel = str(path.relative_to(ROOT))
            for node in ast.walk(tree):
                if isinstance(node, ast.Name):
                    self.assertNotIn(node.id, FORBIDDEN, rel)
                if isinstance(node, ast.Attribute):
                    self.assertNotIn(node.attr, FORBIDDEN, rel)
                    self.assertNotEqual(node.attr, 'plan', rel)
                if isinstance(node, (ast.Import, ast.ImportFrom)):
                    for alias in node.names:
                        self.assertNotIn(alias.name, FORBIDDEN, rel)

    def test_deleted_a_side_classes_not_importable(self):
        for name in FORBIDDEN:
            self.assertFalse(hasattr(build_lease, name), name)
            self.assertFalse(hasattr(build_wiring, name), name)
        self.assertFalse(hasattr(build_lease, 'Shared' + 'CreateBudget'))
        # Lease-side contract survives the deletion unchanged.
        self.assertEqual(build_lease.bootstrap_plan(),
                         build_lease.BOOTSTRAP_STEPS)
        self.assertEqual(build_wiring.count_by_kind(
            [{}, {'kind': 'build'}, {'kind': 'session'}]),
            {'session': 2, 'build': 1})


class SnapshotDtoTests(unittest.TestCase):
    def test_kind_translation_one_place(self):
        s = make_rotation_snapshot(
            leases=[{'id': 'a', 'state': 'active'},
                    {'id': 'b', 'kind': 'session', 'state': 'starting'},
                    {'id': 'c', 'kind': 'build', 'state': 'active'}],
            demand=[{'id': 'd1', 'kind': 'session', 'state': 'queued'},
                    {'id': 'd2', 'kind': 'build', 'state': 'queued'}],
            queue=[{'id': 'q1', 'kind': 'session'}],
            session_min=2)
        self.assertEqual([x['role'] for x in s['leases']],
                         ['session', 'session', 'build'])
        self.assertEqual([x['kind'] for x in s['demand']],
                         ['session', 'build'])
        self.assertEqual(s['queue'][0]['kind'], 'session')
        self.assertEqual(s['min_session'], 2)

    def test_missing_inputs_omitted_not_zero_filled(self):
        s = make_rotation_snapshot(session_min=2)
        for key in ('leases', 'demand', 'queue'):
            self.assertNotIn(key, s)
        s = snap()
        self.assertEqual(s['demand'], [])  # measured empty stays empty

    def test_snapshot_missing_demand_unknown_not_zero(self):
        controller = RecordingController()
        a = adapter(controller)
        s = make_rotation_snapshot(leases=[], queue=[], session_min=2)
        plan = a.tick(s, now=NOW)
        self.assertEqual(plan['status'], 'partial_unknown')
        self.assertIn('demand', plan['unknown_fields'])
        # Session floor is a safe lower bound and still ensures;
        # build account is UNKNOWN/hold, no invented demand ids.
        self.assertEqual(controller.calls, [('session', 2)])
        self.assertIsNone(plan['accounts']['build']['deficit'])
        build_action = [x for x in plan['actions']
                        if x['account'] == 'build'][0]
        self.assertEqual(build_action['action'], 'hold')


class TickWiringTests(unittest.TestCase):
    def test_shadow_tick_reserves_no_budget(self):
        controller = RecordingController()
        a = adapter(controller)
        for i in range(2):
            plan = a.tick(snap(), now=NOW + i, dry_run=True)
            self.assertTrue(plan['dry_run'])
        self.assertEqual(controller.calls, [])
        self.assertEqual(a.budget.ledger(NOW)['used_in_window'], 0)

    def test_one_tick_reserves_once_pending_blocks_duplicate(self):
        controller = RecordingController()
        a = adapter(controller)
        a.tick(snap(), now=NOW)
        self.assertEqual(controller.calls, [('session', 2)])
        # Bare-int accepted: caller records the outcome exactly once;
        # recording must not charge the budget a second time.
        a.record_result('session', True, now=NOW)
        self.assertEqual(
            a.budget.ledger(NOW)['by_kind']['session']['attempts'], 2)
        plan = a.tick(snap(), now=NOW + 30)  # leases not yet visible
        self.assertEqual(controller.calls, [('session', 2)])
        self.assertEqual(plan['accounts']['session']['committed'], 2)
        self.assertEqual(a.budget.ledger(NOW)['used_in_window'], 2)

    def test_record_result_exactly_once(self):
        controller = RecordingController(
            reply={'accepted': 1, 'success': False,
                   'error_code': 'quota_exceeded'})
        a = adapter(controller)
        a.tick(snap(session_min=1), now=NOW)
        ledger = a.budget.ledger(NOW)['by_kind']['session']
        self.assertEqual(ledger['attempts'], 1)   # charged at allocate
        self.assertEqual(ledger['failed'], 1)     # booked exactly once
        self.assertEqual(ledger['fail_streak'], 1)
        # Next tick defers on backoff instead of re-ensuring.
        plan = a.tick(snap(session_min=1), now=NOW + 1)
        self.assertEqual(len(controller.calls), 1)
        deferred = [d for d in plan['deferred']
                    if d['account'] == 'session']
        self.assertEqual(len(deferred), 1)
        self.assertEqual(deferred[0]['blocked_by'], 'backoff')
        self.assertGreater(deferred[0]['retry_after_s'], 0)

    def test_restart_state_roundtrip_no_double_burn(self):
        controller = RecordingController()
        a = adapter(controller)
        a.tick(snap(), now=NOW)
        state = a.export_state()
        controller2 = RecordingController()
        b = adapter(controller2)
        b.import_state(state, now=NOW + 10)
        plan = b.tick(snap(), now=NOW + 10)
        self.assertEqual(controller2.calls, [])
        self.assertEqual(plan['budget']['used_in_window'], 2)
        self.assertEqual(plan['accounts']['session']['committed'], 2)

    def test_build_deficit_never_covers_session(self):
        controller = RecordingController()
        a = adapter(controller, max_creates_per_window=None)
        s = snap(demand=[{'id': 'd%d' % i, 'kind': 'build',
                          'state': 'queued'} for i in range(3)])
        a.tick(s, now=NOW)
        self.assertEqual(sorted(controller.calls),
                         [('build', 3), ('session', 2)])


if __name__ == '__main__':
    unittest.main(verbosity=2)

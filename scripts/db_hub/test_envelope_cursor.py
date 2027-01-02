"""db-hub-p1-envelope red tests (unittest, frozen Then).

phase: red
change_kind: infra
test_types: integration, acceptance, regression
then_hash: 071cbabb0e2406c818b05df4dc7f709625f855943b56f3b5099acfc28cf76298
true_row_keywords: envelope_cursor_harvest

Coverage / scenario mapping (S1-S8):
  S1 happy       : incremental harvest with monotonic cursor; valid file count
                   equals inserted count (zero reconcile drift); result carries
                   keyword envelope_cursor_harvest.
  S2 boundary    : daily-new boundary 500 (no alert) vs 501 (alert); alert is
                   based on newly inserted rows; empty delta keeps cursor and
                   does not move it backwards.
  S3 error       : malformed entries (non-dict / missing fingerprint) are
                   quarantined and never enter the cursor; replay is idempotent
                   and inserts zero; baseline reconcile reports zero when counts
                   match so cursor loss cannot silently mis-reconcile.
  S4 wiring      : harvest + reconcile produce the DB-side inserted/cursor/
                   reconcile facts consumed by the keeper line (integration).
  S5 regression  : legacy path replay of the same batch yields the same cursor
                   and zero duplicate inserts (regression).
  S6 behavior    : harvest result exposes inserted/quarantined/cursor/alert/
                   keyword fields needed for the single keeper DB segment.
  S7 lifecycle   : cursor retention across incremental rounds; replay after a
                   known cursor resumes without duplicates or omitted entries.
  S8 presentation: empty/expected harvest is neutral (alert=False, no error
                   state); only >500 new rows raises alert with numbers intact.
  diff_pct: >=80
  mutation: >=90 (infra: exemption noted, contract tests still cover boundaries)
  property: cursor monotonicity + harvest idempotency + zstd round-trip
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

_IMPORT_ERROR = None
try:
    from envelope_cursor import (  # noqa: E402
        bundle_zstd,
        harvest,
        reconcile,
        unbundle_zstd,
    )
except Exception as exc:  # missing envelope_cursor.py / missing frozen API -> red
    _IMPORT_ERROR = exc

RECONCILE_KEYS = {
    "candidate",
    "applied",
    "unknown",
    "skipped",
    "mismatch",
    "gate_events",
}


class EnvelopeCursorRedTestBase(unittest.TestCase):
    def setUp(self):
        if _IMPORT_ERROR is not None:
            raise _IMPORT_ERROR

    def cursor_set(self, cursor):
        self.assertIsInstance(cursor, (set, list))
        return set(cursor)


class TestDbHubP1EnvelopeCursor(EnvelopeCursorRedTestBase):
    """Frozen unit contract for harvest / reconcile / zstd bundle."""

    def test_harvest_incremental_cursor_keyword_and_zero_drift(self):
        """S1 happy: insert counts, keyword, monotonic cursor, zero reconcile."""
        files = [
            {"fingerprint": "fp-1", "path": "envelopes/a.json", "payload": {"n": 1}},
            {"fingerprint": "fp-2", "path": "handles/b.json", "payload": {"n": 2}},
            {"fingerprint": "fp-3", "path": "envelopes/c.json", "payload": {"n": 3}},
        ]
        result = harvest(files, [])
        self.assertEqual(result["inserted"], len(files))
        self.assertEqual(result["quarantined"], 0)
        self.assertIs(result["alert"], False)
        self.assertEqual(result["keyword"], "envelope_cursor_harvest")
        self.assertEqual(self.cursor_set(result["cursor"]), {"fp-1", "fp-2", "fp-3"})
        self.assertEqual(result["inserted"] + result["quarantined"], len(files))

        # Incremental round advances monotonically and retains prior cursor.
        result2 = harvest([{"fingerprint": "fp-4", "payload": "next"}], result["cursor"])
        self.assertEqual(result2["inserted"], 1)
        self.assertEqual(result2["quarantined"], 0)
        self.assertIs(result2["alert"], False)
        self.assertEqual(result2["keyword"], "envelope_cursor_harvest")
        self.assertEqual(
            self.cursor_set(result2["cursor"]),
            {"fp-1", "fp-2", "fp-3", "fp-4"},
        )

        # DB counts match file counts: all six reconcile dimensions are zero.
        file_counts = {
            "candidate": 4,
            "applied": 4,
            "unknown": 0,
            "skipped": 0,
            "mismatch": 0,
            "gate_events": 4,
        }
        db_counts = dict(file_counts)
        diff = reconcile(file_counts, db_counts)
        self.assertEqual(set(diff.keys()), RECONCILE_KEYS)
        self.assertEqual(diff, {key: 0 for key in RECONCILE_KEYS})

    def test_harvest_daily_boundary_500_501_and_empty_delta(self):
        """S2 boundary: >500 new alerts, =500 does not; empty cursor unchanged."""
        files_500 = [{"fingerprint": f"fp-500-{i}"} for i in range(500)]
        at_limit = harvest(files_500, [])
        self.assertEqual(at_limit["inserted"], 500)
        self.assertEqual(at_limit["quarantined"], 0)
        self.assertIs(at_limit["alert"], False)
        self.assertEqual(at_limit["keyword"], "envelope_cursor_harvest")
        self.assertEqual(len(self.cursor_set(at_limit["cursor"])), 500)

        files_501 = [{"fingerprint": f"fp-501-{i}"} for i in range(501)]
        over_limit = harvest(files_501, [])
        self.assertEqual(over_limit["inserted"], 501)
        self.assertIs(over_limit["alert"], True)
        self.assertEqual(over_limit["keyword"], "envelope_cursor_harvest")
        self.assertEqual(len(self.cursor_set(over_limit["cursor"])), 501)

        # Alert follows newly inserted rows: 1 old + 500 new is still 500 new.
        mixed_cursor = set(at_limit["cursor"])
        mixed = [{"fingerprint": "fp-500-0"}] + [
            {"fingerprint": f"fp-new-{i}"} for i in range(500)
        ]
        mixed_result = harvest(mixed, mixed_cursor)
        self.assertEqual(mixed_result["inserted"], 500)
        self.assertIs(mixed_result["alert"], False)

        # Replaying a >500 batch inserts zero and must not alert again.
        replay = harvest(files_501, over_limit["cursor"])
        self.assertEqual(replay["inserted"], 0)
        self.assertEqual(replay["quarantined"], 0)
        self.assertIs(replay["alert"], False)
        self.assertEqual(
            self.cursor_set(replay["cursor"]),
            self.cursor_set(over_limit["cursor"]),
        )

        # Empty delta keeps cursor unchanged (no rollback).
        before = {"fp-keep-1", "fp-keep-2"}
        empty = harvest([], before)
        self.assertEqual(empty["inserted"], 0)
        self.assertEqual(empty["quarantined"], 0)
        self.assertIs(empty["alert"], False)
        self.assertEqual(empty["keyword"], "envelope_cursor_harvest")
        self.assertEqual(self.cursor_set(empty["cursor"]), before)

        empty_list = harvest([], list(before))
        self.assertEqual(self.cursor_set(empty_list["cursor"]), before)

    def test_harvest_quarantine_isolation_and_idempotent_replay(self):
        """S3 error: malformed quarantined out of table/cursor; replay idempotent."""
        files = [
            {"fingerprint": "fp-good-1", "payload": "a"},
            "not-a-dict",
            {"payload": "missing-fingerprint"},
            None,
            {"fingerprint": "", "payload": "empty-fingerprint"},
            {"fingerprint": "fp-good-2", "payload": "b"},
        ]
        first = harvest(files, set())
        # Entries without a usable fingerprint are malformed; valid ones insert.
        self.assertEqual(first["inserted"], 2)
        self.assertEqual(first["quarantined"], 4)
        self.assertIs(first["alert"], False)
        self.assertEqual(first["keyword"], "envelope_cursor_harvest")
        cursor = self.cursor_set(first["cursor"])
        self.assertEqual(cursor, {"fp-good-1", "fp-good-2"})
        self.assertNotIn("", cursor)

        # Repeated harvest of the same malformed+valid batch inserts nothing.
        replay = harvest(files, first["cursor"])
        self.assertEqual(replay["inserted"], 0)
        self.assertEqual(replay["quarantined"], 4)
        self.assertIs(replay["alert"], False)
        self.assertEqual(replay["keyword"], "envelope_cursor_harvest")
        self.assertEqual(self.cursor_set(replay["cursor"]), cursor)

        # Only genuinely new valid fingerprints are inserted on the next round.
        next_round = harvest(
            [
                {"fingerprint": "fp-good-1", "payload": "repeat"},
                {"fingerprint": "fp-good-3", "payload": "new"},
            ],
            replay["cursor"],
        )
        self.assertEqual(next_round["inserted"], 1)
        self.assertEqual(next_round["quarantined"], 0)
        self.assertEqual(
            self.cursor_set(next_round["cursor"]),
            {"fp-good-1", "fp-good-2", "fp-good-3"},
        )

        # Baseline rebuild/reconcile must not fake-write-off missing counters:
        # equality is all-zero, and an unknown/skipped gap is named numerically.
        self.assertEqual(reconcile({}, {}), {key: 0 for key in RECONCILE_KEYS})
        drift = reconcile(
            {"candidate": 10, "applied": 8, "unknown": 1, "skipped": 0},
            {"candidate": 9, "applied": 8, "unknown": 0, "skipped": 0},
        )
        self.assertEqual(set(drift.keys()), RECONCILE_KEYS)
        self.assertEqual(drift["candidate"], 1)
        self.assertEqual(drift["applied"], 0)
        self.assertEqual(drift["unknown"], 1)
        self.assertEqual(drift["skipped"], 0)
        self.assertEqual(drift["mismatch"], 0)
        self.assertEqual(drift["gate_events"], 0)

    def test_reconcile_six_dimensions_all_equal_and_missing_keys_zero(self):
        """S3/S4 integration: reconcile = file-db across all six dimensions."""
        files = {
            "candidate": 20,
            "applied": 15,
            "unknown": 4,
            "skipped": 2,
            "mismatch": 5,
            "gate_events": 7,
        }
        db = {
            "candidate": 18,
            "applied": 16,
            "unknown": 1,
            "skipped": 3,
            "mismatch": 2,
            "gate_events": 7,
        }
        diff = reconcile(files, db)
        self.assertEqual(set(diff.keys()), RECONCILE_KEYS)
        self.assertEqual(
            diff,
            {
                "candidate": 2,
                "applied": -1,
                "unknown": 3,
                "skipped": -1,
                "mismatch": 3,
                "gate_events": 0,
            },
        )

        # Missing keys on either side default to zero.
        partial = reconcile({"candidate": 5, "unknown": 2}, {"skipped": 3})
        self.assertEqual(set(partial.keys()), RECONCILE_KEYS)
        self.assertEqual(
            partial,
            {
                "candidate": 5,
                "applied": 0,
                "unknown": 2,
                "skipped": -3,
                "mismatch": 0,
                "gate_events": 0,
            },
        )

        # Identical sparse maps still produce all six zero dimensions.
        same = {"applied": 3, "gate_events": 9}
        self.assertEqual(
            reconcile(same, dict(same)),
            {key: 0 for key in RECONCILE_KEYS},
        )

    def test_bundle_unbundle_zstd_roundtrip_nonempty(self):
        """S1 integration: whole-batch zstd bundle round-trips to same file list."""
        files = [
            {
                "fingerprint": "fp-z1",
                "path": "envelope/2027-01-02/a.json",
                "payload": {"text": "跨文件字典 测试", "count": 1},
            },
            {
                "fingerprint": "fp-z2",
                "path": "handles/2027-01-02/b.json",
                "payload": {"text": "重复前缀 repeated-prefix " * 64, "count": 2},
            },
        ]
        data = bundle_zstd(files)
        self.assertIsInstance(data, (bytes, bytearray))
        self.assertGreater(len(data), 0)
        restored = unbundle_zstd(bytes(data))
        self.assertIsInstance(restored, list)
        self.assertEqual(restored, files)

        # Empty batch must still be a valid non-empty bundle round-trip.
        empty_data = bundle_zstd([])
        self.assertIsInstance(empty_data, (bytes, bytearray))
        self.assertGreater(len(empty_data), 0)
        self.assertEqual(unbundle_zstd(bytes(empty_data)), [])

    def test_legacy_replay_same_batch_matches_cursor_without_reapply(self):
        """S5 regression: legacy path replay yields identical cursor, zero reapply."""
        batch = [
            {"fingerprint": "legacy-fp-1", "legacy": True, "payload": "one"},
            {"fingerprint": "legacy-fp-2", "legacy": True, "payload": "two"},
            {"fingerprint": "legacy-fp-3", "legacy": True, "payload": "three"},
        ]
        first = harvest(batch, [])
        self.assertEqual(first["inserted"], 3)
        self.assertEqual(first["quarantined"], 0)
        self.assertEqual(first["keyword"], "envelope_cursor_harvest")
        first_cursor = self.cursor_set(first["cursor"])
        self.assertEqual(first_cursor, {"legacy-fp-1", "legacy-fp-2", "legacy-fp-3"})

        # Legacy path replay against the settled cursor applies nothing twice.
        legacy_replay = harvest(batch, list(first_cursor))
        self.assertEqual(legacy_replay["inserted"], 0)
        self.assertEqual(legacy_replay["quarantined"], 0)
        self.assertIs(legacy_replay["alert"], False)
        self.assertEqual(self.cursor_set(legacy_replay["cursor"]), first_cursor)
        self.assertEqual(legacy_replay["keyword"], "envelope_cursor_harvest")

        # Reconcile of replay shows no applied drift.
        replay_diff = reconcile(
            {"applied": 3, "candidate": 3, "gate_events": 3},
            {"applied": 3, "candidate": 3, "gate_events": 3},
        )
        self.assertEqual(replay_diff, {key: 0 for key in RECONCILE_KEYS})

    def test_harvest_result_shape_supports_keeper_db_segment(self):
        """S6/S4 behavior: result fields identify inserted/cursor/reconcile facts."""
        result = harvest(
            [{"fingerprint": "keeper-fp-1"}, {"fingerprint": "keeper-fp-2"}],
            [],
        )
        for key in ("inserted", "quarantined", "cursor", "alert", "keyword"):
            self.assertIn(key, result)
        self.assertEqual(result["inserted"], 2)
        self.assertEqual(self.cursor_set(result["cursor"]), {"keeper-fp-1", "keeper-fp-2"})
        self.assertEqual(result["keyword"], "envelope_cursor_harvest")
        # Five reconcile counters are present (sixth gate_events tracks evidence).
        diff = reconcile({"applied": 2}, {"applied": 2})
        self.assertTrue(
            {"candidate", "applied", "unknown", "skipped", "mismatch"}.issubset(diff)
        )

    def test_cursor_lifecycle_restore_resumes_without_gap_or_duplicate(self):
        """S7 lifecycle: reusing retained cursor resumes append-only with no gap/dup."""
        owner_a_round1 = [
            {"fingerprint": "a-1", "owner": "owner-a"},
            {"fingerprint": "a-2", "owner": "owner-a"},
        ]
        r1 = harvest(owner_a_round1, [])
        self.assertEqual(r1["inserted"], 2)
        retained = r1["cursor"]

        # Source disabled/restored: empty neutral round preserves history/cursor.
        neutral = harvest([], retained)
        self.assertEqual(neutral["inserted"], 0)
        self.assertIs(neutral["alert"], False)
        self.assertEqual(self.cursor_set(neutral["cursor"]), {"a-1", "a-2"})

        # Resume with overlap + new records: old not re-inserted, new not omitted.
        resume_batch = [
            {"fingerprint": "a-2", "owner": "owner-a"},
            {"fingerprint": "a-3", "owner": "owner-a"},
            {"fingerprint": "a-4", "owner": "owner-a"},
        ]
        resumed = harvest(resume_batch, neutral["cursor"])
        self.assertEqual(resumed["inserted"], 2)
        self.assertEqual(resumed["quarantined"], 0)
        self.assertEqual(resumed["keyword"], "envelope_cursor_harvest")
        self.assertEqual(
            self.cursor_set(resumed["cursor"]),
            {"a-1", "a-2", "a-3", "a-4"},
        )

    def test_expected_empty_is_neutral_and_alert_only_on_overlimit(self):
        """S8 presentation: expected empty is neutral; >500 alert carries state."""
        neutral = harvest([], [])
        self.assertEqual(neutral["inserted"], 0)
        self.assertEqual(neutral["quarantined"], 0)
        self.assertIs(neutral["alert"], False)
        self.assertEqual(neutral["keyword"], "envelope_cursor_harvest")
        for value in neutral.values():
            if isinstance(value, str):
                self.assertNotIn("Error", value)

        fault = harvest(
            [{"fingerprint": f"fault-{i}"} for i in range(501)],
            [],
        )
        self.assertEqual(fault["inserted"], 501)
        self.assertIs(fault["alert"], True)
        self.assertEqual(fault["keyword"], "envelope_cursor_harvest")


if __name__ == "__main__":
    unittest.main()

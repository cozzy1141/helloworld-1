"""db-hub-p3-blobs red tests (unittest, frozen Then).

change_kind=infra; required test types: integration / acceptance / regression.
then_hash: de95ce333cb7b3ad15137ff1cb77c1a1915448ce46336485851d30565889f2f0
true_row_keywords: blob_ref_count_sweep

Scenarios:
  S1 happy       : large patch/transcript objects become blobcas pointers at the
                   8KiB extraction line; same patch two refs -> ref_count=2;
                   patch keeps only diff/base_sha/pointer; transcript keeps
                   tail<=200 lines / <=64KB + event index + cold pointer; revision
                   watermark only moves forward; sweep records
                   blob_ref_count_sweep evidence event.
  S2 boundary    : 8KiB threshold -1/0/+1; retention done>=90 AND ref_count=0;
                   overlimit triggers strictly above df>70 / blobcas>1G /
                   db>2G / envelope daily new>500, equality is not a trigger.
  S3 error       : sweep mark None or incomplete refuses deletion, names missing
                   pointers, deletes nothing (zero false deletes).
  S4 wiring      : dry-run candidate list equals real delete list; keeper line
                   shows blobcas volume, sweep count and overlimit state.
  S5 regression  : legacy/archived blob pointers still dereference; ref_count
                   accounting reconciles to zero with no drift.
  S6 behavior    : keeper single line exposes blobcas volume / sweep count /
                   overlimit trigger status (text-assertable object).
  S7 lifecycle   : disabled blob source is neutral empty with history retained;
                   restore requires full mark rebuild before sweep; cold restore
                   verifies sha256 and retention requires both conditions.
  S8 presentation: expected empty sweep state is neutral and must not contain
                   "Error"; overlimit shows red "OVERLIMIT" with trigger numbers.
"""
import os
import re
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

_IMPORT_ERROR = None
try:
    from blobs import (  # noqa: E402
        EXTRACT_THRESHOLD_BYTES,
        BlobCas,
        cold_restore,
        keeper_line,
        lifecycle_state,
        overlimit,
        patch_pointer,
        retention_due,
        revision_watermark,
        should_extract,
        sweep,
        transcript_tail,
    )
except Exception as exc:  # missing blobs.py / missing frozen API -> per-test red
    _IMPORT_ERROR = exc

POINTER_RE = re.compile(r"^blob://[0-9a-f]{64}$")


class BlobsRedTestBase(unittest.TestCase):
    def setUp(self):
        if _IMPORT_ERROR is not None:
            raise _IMPORT_ERROR

    def assertPointer(self, pointer):
        self.assertIsInstance(pointer, str)
        self.assertRegex(pointer, POINTER_RE)

    def assertHasNumber(self, text, value):
        self.assertTrue(
            str(value) in text or f"{value:,}" in text,
            f"missing number {value!r} in keeper line: {text!r}",
        )


class TestDbHubP3Blobs(BlobsRedTestBase):
    """Frozen S1-S8 contract for blobs.py."""

    def test_same_patch_ref_count_two_and_pointer_only(self):
        """S1 happy: pointerization, ref_count=2, patch pointer-only, tail limits."""
        cas = BlobCas()
        data = b"PATCH-FULL-FILE-CONTENT-" * 512  # large file body, never in pointer

        p1 = cas.put(data, "ref-a")
        p2 = cas.put(data, "ref-b")
        self.assertPointer(p1)
        self.assertEqual(p1, p2)
        self.assertNotIn("PATCH-FULL-FILE-CONTENT", p1)
        self.assertEqual(cas.ref_count(p1), 2)
        self.assertEqual(cas.resolve(p1), data)

        # release(ref) decrements ref_count, independent fresh cas.
        rel_cas = BlobCas()
        rel_pointer = rel_cas.put(b"release-me", "rel-1")
        rel_cas.put(b"release-me", "rel-2")
        self.assertEqual(rel_cas.ref_count(rel_pointer), 2)
        rel_cas.release("rel-1")
        self.assertEqual(rel_cas.ref_count(rel_pointer), 1)
        rel_cas.release("rel-2")
        self.assertEqual(rel_cas.ref_count(rel_pointer), 0)

        # patch_pointer keeps only diff/base_sha/pointer, never full/content.
        diff = "diff --git a/x b/x\n" + ("+added line\n" * 800)
        patch = patch_pointer(diff, "abc123base")
        self.assertEqual(set(patch.keys()), {"diff", "base_sha", "pointer"})
        self.assertNotIn("full", patch)
        self.assertNotIn("content", patch)
        self.assertEqual(patch["diff"], diff)
        self.assertEqual(patch["base_sha"], "abc123base")
        self.assertPointer(patch["pointer"])

        # transcript_tail bounds: <=200 lines and <=64KB encoded; cold full text.
        lines = [f"line-{i:04d}" for i in range(300)]
        tr = transcript_tail(lines, max_lines=200, max_bytes=65536)
        self.assertIn("tail", tr)
        self.assertIsInstance(tr["index"], list)
        self.assertPointer(tr["cold_pointer"])
        tail_lines = (
            tr["tail"].splitlines()
            if isinstance(tr["tail"], str)
            else list(tr["tail"])
        )
        self.assertLessEqual(len(tail_lines), 200)
        self.assertLessEqual(
            len("\n".join(tail_lines).encode("utf-8")), 65536
        )
        self.assertIn("line-0299", "\n".join(tail_lines))
        self.assertNotIn("line-0000", "\n".join(tail_lines))

        big_lines = [f"BIG-{i}-" + ("z" * 4000) for i in range(30)]
        tr_big = transcript_tail(big_lines, max_lines=200, max_bytes=65536)
        big_tail_lines = (
            tr_big["tail"].splitlines()
            if isinstance(tr_big["tail"], str)
            else list(tr_big["tail"])
        )
        self.assertLessEqual(len(big_tail_lines), 200)
        self.assertLessEqual(
            len("\n".join(big_tail_lines).encode("utf-8")), 65536
        )

        # revision watermark only advances.
        self.assertEqual(revision_watermark(5, 5), 5)
        self.assertEqual(revision_watermark(5, 10), 10)
        self.assertEqual(revision_watermark(10, 5), 10)
        self.assertEqual(revision_watermark(0, 1), 1)

        # sweep on full live mark emits blob_ref_count_sweep evidence event.
        res = sweep({p1}, dry_run=False)
        self.assertFalse(res["refused"])
        events = cas.evidence_events()
        self.assertTrue(
            any(
                isinstance(ev, dict)
                and "blob_ref_count_sweep" in str(ev.get("event", ""))
                for ev in events
            ),
            f"expected blob_ref_count_sweep event, got {events!r}",
        )

    def test_extract_threshold_8kib_boundary(self):
        """S2 boundary: 8KiB threshold is exact inclusive extraction boundary."""
        self.assertEqual(EXTRACT_THRESHOLD_BYTES, 8192)
        self.assertIs(should_extract(8191), False)
        self.assertIs(should_extract(8192), True)
        self.assertIs(should_extract(8193), True)

    def test_retention_and_overlimit_triggers(self):
        """S2 boundary: retention double-condition and strict overlimit edges."""
        self.assertIs(retention_due(90, 0), True)
        self.assertIs(retention_due(180, 0), True)
        self.assertIs(retention_due(89, 0), False)
        self.assertIs(retention_due(90, 1), False)
        self.assertIs(retention_due(180, 2), False)
        self.assertIs(retention_due(89, 1), False)

        # Equality on every boundary must NOT trigger.
        at_edge = overlimit(70, 1_000_000_000, 2_000_000_000, 500)
        self.assertIs(at_edge["triggered"], False)
        self.assertIs(at_edge["df_pct"], False)
        self.assertIs(at_edge["blobcas_bytes"], False)
        self.assertIs(at_edge["db_bytes"], False)
        self.assertIs(at_edge["envelope_daily_new"], False)

        df_hit = overlimit(70.1, 1_000_000_000, 2_000_000_000, 500)
        self.assertIs(df_hit["df_pct"], True)
        self.assertIs(df_hit["triggered"], True)

        cas_hit = overlimit(70, 1_000_000_001, 2_000_000_000, 500)
        self.assertIs(cas_hit["blobcas_bytes"], True)
        self.assertIs(cas_hit["triggered"], True)

        db_hit = overlimit(70, 1_000_000_000, 2_000_000_001, 500)
        self.assertIs(db_hit["db_bytes"], True)
        self.assertIs(db_hit["triggered"], True)

        env_hit = overlimit(70, 1_000_000_000, 2_000_000_000, 501)
        self.assertIs(env_hit["envelope_daily_new"], True)
        self.assertIs(env_hit["triggered"], True)

    def test_sweep_refuses_incomplete_mark_zero_delete(self):
        """S3 error: incomplete/None mark refuses sweep and names missing."""
        cas = BlobCas()
        d1 = b"alive-one-" * 20
        d2 = b"alive-two-" * 20
        p1 = cas.put(d1, "live-1")
        p2 = cas.put(d2, "live-2")

        none_res = sweep(None, dry_run=False)
        self.assertIs(none_res["refused"], True)
        self.assertEqual(none_res["deleted"], [])
        self.assertIn(p1, none_res["missing"])
        self.assertIn(p2, none_res["missing"])

        incomplete = sweep({p1}, dry_run=False)
        self.assertIs(incomplete["refused"], True)
        self.assertEqual(incomplete["deleted"], [])
        self.assertIn(p2, incomplete["missing"])

        incomplete_dry = sweep({p1}, dry_run=True)
        self.assertIs(incomplete_dry["refused"], True)
        self.assertEqual(incomplete_dry["deleted"], [])
        self.assertIn(p2, incomplete_dry["missing"])

        # Zero false deletes: both live blobs still resolve unchanged.
        self.assertEqual(cas.resolve(p1), d1)
        self.assertEqual(cas.resolve(p2), d2)
        self.assertEqual(cas.ref_count(p1), 1)
        self.assertEqual(cas.ref_count(p2), 1)

    def test_dry_run_matches_real_delete(self):
        """S4 wiring: full mark dry-run candidates match real deletion list."""
        cas = BlobCas()
        live_data = b"live-blob-data" * 30
        dead_data = b"dead-blob-data" * 30
        p_live = cas.put(live_data, "live-ref")
        p_dead = cas.put(dead_data, "dead-ref")
        cas.release("dead-ref")

        full_mark = {p_live}
        dry = sweep(full_mark, dry_run=True)
        self.assertIs(dry["refused"], False)
        self.assertIn(p_dead, dry["deleted"])
        self.assertNotIn(p_live, dry["deleted"])
        # Dry-run must not actually delete.
        self.assertEqual(cas.resolve(p_dead), dead_data)
        self.assertEqual(cas.ref_count(p_dead), 0)

        real = sweep(full_mark, dry_run=False)
        self.assertIs(real["refused"], False)
        self.assertEqual(real["deleted"], dry["deleted"])

        events = cas.evidence_events()
        self.assertTrue(
            any(
                isinstance(ev, dict)
                and "blob_ref_count_sweep" in str(ev.get("event", ""))
                for ev in events
            ),
            f"expected blob_ref_count_sweep event, got {events!r}",
        )

    def test_legacy_pointer_dereference_refcount_reconcile(self):
        """S5 regression: legacy archived pointers dereference, ref_count zero drift."""
        cas = BlobCas()
        archived = b"archived-transcript-pointer-body-" * 40
        p = cas.put(archived, "legacy/ref-1")
        p2 = cas.put(archived, "legacy/ref-2")
        self.assertEqual(p, p2)
        self.assertEqual(cas.resolve(p), archived)
        self.assertEqual(cas.ref_count(p), 2)

        cas.release("legacy/ref-1")
        self.assertEqual(cas.ref_count(p), 1)
        self.assertEqual(cas.resolve(p), archived)
        keep = sweep({p}, dry_run=True)
        self.assertFalse(keep["refused"])
        self.assertNotIn(p, keep["deleted"])

        cas.release("legacy/ref-2")
        self.assertEqual(cas.ref_count(p), 0)
        dry = sweep(set(), dry_run=True)
        self.assertFalse(dry["refused"])
        self.assertIn(p, dry["deleted"])
        real = sweep(set(), dry_run=False)
        self.assertIn(p, real["deleted"])

    def test_keeper_line_shows_blobcas_and_sweep(self):
        """S4 wiring / S6 behavior: one line names blobcas volume, sweep, status."""
        neutral_state = overlimit(10, 4096, 8192, 12)
        neutral_line = keeper_line(4096, 7, neutral_state)
        self.assertIsInstance(neutral_line, str)
        self.assertNotIn("\n", neutral_line)
        self.assertIn("blobcas", neutral_line.lower())
        self.assertIn("sweep", neutral_line.lower())
        self.assertHasNumber(neutral_line, 4096)
        self.assertHasNumber(neutral_line, 7)
        self.assertNotIn("Error", neutral_line)
        self.assertNotIn("OVERLIMIT", neutral_line)

        empty_line = keeper_line(0, 0, overlimit(10, 0, 0, 0))
        self.assertIn("blobcas", empty_line.lower())
        self.assertIn("sweep", empty_line.lower())
        self.assertNotIn("Error", empty_line)

        red_state = overlimit(75, 1_500_000_000, 100, 10)
        red_line = keeper_line(1_500_000_000, 3, red_state)
        self.assertIn("OVERLIMIT", red_line)
        self.assertIn("75", red_line)
        self.assertHasNumber(red_line, 1_500_000_000)
        self.assertHasNumber(red_line, 3)

    def test_lifecycle_disable_neutral_and_restore_full_mark(self):
        """S7 lifecycle: disable is neutral+history; restore rebuilds full mark."""
        disabled = lifecycle_state(False)
        self.assertEqual(disabled["presentation"], "neutral_empty")
        self.assertIs(disabled["history_retained"], True)

        restored = lifecycle_state(True)
        self.assertIs(restored["requires_full_mark_rebuild"], True)

        # After restore, full mark rebuild allows sweep to delete zero-ref blob.
        cas = BlobCas()
        p_live = cas.put(b"restored-live", "restore/live")
        p_dead = cas.put(b"restored-dead", "restore/dead")
        cas.release("restore/dead")
        rebuilt_mark = {p_live}
        res = sweep(rebuilt_mark, dry_run=True)
        self.assertIs(res["refused"], False)
        self.assertIn(p_dead, res["deleted"])

    def test_cold_restore_hash_and_retention_double_condition(self):
        """S7 lifecycle: cold restore sha256 check; retention needs both conditions."""
        lines = ["FIRST_LINE"] + [f"row-{i}" for i in range(1, 260)] + ["LAST_LINE"]
        tr = transcript_tail(lines, max_lines=200, max_bytes=65536)
        cold_pointer = tr["cold_pointer"]
        self.assertPointer(cold_pointer)
        expected_sha = cold_pointer.split("://", 1)[1]

        restored = cold_restore(cold_pointer, expected_sha)
        self.assertIsInstance(restored, (bytes, bytearray))
        restored_text = bytes(restored).decode("utf-8")
        self.assertIn("FIRST_LINE", restored_text)
        self.assertIn("LAST_LINE", restored_text)

        with self.assertRaises(ValueError):
            cold_restore(cold_pointer, "0" * 64)

        self.assertIs(retention_due(90, 0), True)
        self.assertIs(retention_due(89, 0), False)
        self.assertIs(retention_due(90, 1), False)

    def test_presentation_empty_neutral_overlimit_red_with_numbers(self):
        """S8 presentation: expected empty is neutral; only overlimit is red+numbers."""
        neutral = keeper_line(0, 0, overlimit(10, 0, 0, 0))
        self.assertNotIn("Error", neutral)
        self.assertNotIn("OVERLIMIT", neutral)
        disabled = lifecycle_state(False)
        self.assertEqual(disabled["presentation"], "neutral_empty")

        df_fault = keeper_line(128, 0, overlimit(85, 0, 0, 0))
        self.assertIn("OVERLIMIT", df_fault)
        self.assertIn("85", df_fault)
        self.assertNotIn("Error", df_fault)

        cas_fault = keeper_line(
            1_500_000_000,
            0,
            overlimit(10, 1_500_000_000, 0, 0),
        )
        self.assertIn("OVERLIMIT", cas_fault)
        self.assertHasNumber(cas_fault, 1_500_000_000)


if __name__ == "__main__":
    unittest.main()

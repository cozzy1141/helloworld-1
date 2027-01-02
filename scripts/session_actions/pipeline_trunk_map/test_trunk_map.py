"""Red-phase tests for scripts/session_actions/pipeline_trunk_map/trunk_map.py.

phase: red
change_kind: deploy
test_types: integration, acceptance, regression
required test types (deploy): integration / acceptance / regression
then_hash: 121ef9671b7dcc85a982f5c5cdf753c510ccfccffc842a645734c7d035a69e8f
true_row_keywords: pipeline_trunk_mapped

Scenarios (S1-S8) covered:
  S1 happy       : DEFAULT_TRUNK_MAP is the single source of truth and holds
                   bridge -> cozzy1141/helloworld-1@feature-bridge plus a
                   stickland1101/* @main entry; resolve returns mapped with the
                   pipeline_trunk_mapped event; route_feat matches resolve and
                   never crosses repo/branch.
  S2 boundary    : unknown project or explicit/missing mapping returns
                   status=UNKNOWN with repo/trunk None; it never defaults to a
                   stickland main entry.
  S3 error       : validate_mapping accepts tuple or "repo@trunk" existing
                   sets; any missing trunk fails closed with code
                   "missing_trunk" naming the offending project.
  S4 wiring      : every stage (resolve/route_feat/validate/render) reads the
                   mapping argument (or DEFAULT_TRUNK_MAP) rather than hardcoding
                   bridge/stickland; caller chain with the default table hits
                   the mapping at every step.
  S5 regression  : legacy stickland main path still resolves trunk=="main"
                   unchanged.
  S6 behavior    : render_trunk_status lists every project, repo, trunk and
                   each supplied head value so the double-trunk state is
                   text-identifiable.
  S7 lifecycle   : register_trunk/remove_trunk return new dicts without
                   mutating inputs; removal makes the project UNKNOWN with no
                   route target (no residual dispatch), re-register restores
                   mapped routing.
  S8 presentation: empty/None mapping renders a neutral message containing
                   "暂无" and no "Error" red text.

Then contract is frozen for green/blue; do not edit these assertions.
"""
import copy
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

_IMPORT_ERROR = None
try:
    import trunk_map  # noqa: E402
    from trunk_map import (  # noqa: E402
        DEFAULT_TRUNK_MAP,
        register_trunk,
        remove_trunk,
        render_trunk_status,
        resolve_trunk,
        route_feat,
        validate_mapping,
    )
except Exception as exc:  # missing trunk_map.py / missing frozen API -> red
    _IMPORT_ERROR = exc
    trunk_map = None
    DEFAULT_TRUNK_MAP = None
    register_trunk = remove_trunk = render_trunk_status = None
    resolve_trunk = route_feat = validate_mapping = None

BRIDGE_REPO = "cozzy1141/helloworld-1"
BRIDGE_TRUNK = "feature-bridge"


def _find_stickland_main(mapping):
    for project, entry in mapping.items():
        if (
            isinstance(entry, dict)
            and str(entry.get("repo", "")).startswith("stickland1101/")
            and entry.get("trunk") == "main"
        ):
            return project, entry
    raise AssertionError(
        "DEFAULT_TRUNK_MAP must contain a stickland1101/* @main mapping: %r"
        % (mapping,)
    )


def _result_text(result):
    return json.dumps(result, ensure_ascii=False, default=str, sort_keys=True)


def _codes_text(result):
    codes = result.get("codes", [])
    if isinstance(codes, (list, tuple, set)):
        return " ".join(str(code) for code in codes)
    return str(codes)


def _route_target(result):
    """Extract (repo, trunk) from route_feat's frozen target shape."""
    if isinstance(result, dict):
        repo = result.get("repo")
        trunk = result.get("trunk")
        if repo is None and "target" in result:
            target = result["target"]
            if isinstance(target, (tuple, list)) and len(target) == 2:
                repo, trunk = target
        return repo, trunk
    if isinstance(result, (tuple, list)) and len(result) == 2:
        return result[0], result[1]
    raise AssertionError(
        "route_feat must return a target mapping or 2-tuple, got %r" % (result,)
    )


class TrunkMapTestBase(unittest.TestCase):
    def setUp(self):
        if _IMPORT_ERROR is not None:
            raise _IMPORT_ERROR

    def assertRouteUnknown(self, result):
        self.assertIsInstance(
            result, dict, "UNKNOWN route must carry status, got %r" % (result,)
        )
        self.assertEqual(result.get("status"), "UNKNOWN")
        self.assertIsNone(result.get("repo"))
        self.assertIsNone(result.get("trunk"))
        self.assertIsNone(result.get("target"))


class TestS1HappyDualTrunkMapping(TrunkMapTestBase):
    def test_s1_default_map_is_single_truth_with_bridge_and_stickland_main(self):
        self.assertIsInstance(
            trunk_map.DEFAULT_TRUNK_MAP,
            dict,
            "DEFAULT_TRUNK_MAP must be the single-source mapping dict",
        )
        mapping = trunk_map.DEFAULT_TRUNK_MAP
        self.assertIn("bridge", mapping)
        self.assertIsInstance(mapping["bridge"], dict)
        self.assertEqual(mapping["bridge"].get("repo"), BRIDGE_REPO)
        self.assertEqual(mapping["bridge"].get("trunk"), BRIDGE_TRUNK)

        stickland_project, stickland_entry = _find_stickland_main(mapping)
        self.assertNotEqual(stickland_project, "bridge")
        self.assertTrue(stickland_entry["repo"].startswith("stickland1101/"))
        self.assertEqual(stickland_entry["trunk"], "main")

    def test_s1_resolve_mapped_status_and_pipeline_trunk_mapped_event(self):
        bridge = resolve_trunk("bridge")
        self.assertIsInstance(bridge, dict)
        self.assertEqual(bridge.get("project"), "bridge")
        self.assertEqual(bridge.get("repo"), BRIDGE_REPO)
        self.assertEqual(bridge.get("trunk"), BRIDGE_TRUNK)
        self.assertEqual(bridge.get("status"), "mapped")
        self.assertEqual(bridge.get("event"), "pipeline_trunk_mapped")

        stickland_project, stickland_entry = _find_stickland_main(
            trunk_map.DEFAULT_TRUNK_MAP
        )
        legacy = resolve_trunk(stickland_project)
        self.assertEqual(legacy.get("project"), stickland_project)
        self.assertEqual(legacy.get("repo"), stickland_entry["repo"])
        self.assertEqual(legacy.get("trunk"), "main")
        self.assertEqual(legacy.get("status"), "mapped")
        self.assertEqual(legacy.get("event"), "pipeline_trunk_mapped")

    def test_s1_route_feat_matches_resolve_without_crossing_repo_or_branch(self):
        bridge_resolved = resolve_trunk("bridge")
        bridge_target = _route_target(route_feat("bridge"))
        self.assertEqual(
            bridge_target, (BRIDGE_REPO, BRIDGE_TRUNK)
        )
        self.assertEqual(
            bridge_target,
            (bridge_resolved.get("repo"), bridge_resolved.get("trunk")),
        )

        stickland_project, stickland_entry = _find_stickland_main(
            trunk_map.DEFAULT_TRUNK_MAP
        )
        legacy_resolved = resolve_trunk(stickland_project)
        legacy_target = _route_target(route_feat(stickland_project))
        self.assertEqual(
            legacy_target, (stickland_entry["repo"], "main")
        )
        self.assertEqual(
            legacy_target,
            (legacy_resolved.get("repo"), legacy_resolved.get("trunk")),
        )
        # The two trunks must not bleed into each other.
        self.assertNotEqual(bridge_target, legacy_target)
        self.assertNotEqual(bridge_target[0], legacy_target[0])
        self.assertNotEqual(bridge_target[1], legacy_target[1])


class TestS2BoundaryUnknownStopsDispatch(TrunkMapTestBase):
    def test_s2_unknown_project_reports_unknown_without_stickland_default(self):
        for project in ("ghost", "unknown-project", "bridge-typo"):
            with self.subTest(project=project):
                result = resolve_trunk(project)
                self.assertEqual(result.get("status"), "UNKNOWN")
                self.assertIsNone(result.get("repo"))
                self.assertIsNone(result.get("trunk"))
                self.assertNotIn("stickland1101/", _result_text(result))
            with self.subTest(project=project, route=True):
                self.assertRouteUnknown(route_feat(project))

    def test_s2_missing_mapping_entry_is_unknown_not_default_fallback(self):
        # Explicit empty mapping must not silently fall back to defaults.
        for project in ("bridge", "legacy"):
            with self.subTest(project=project):
                result = resolve_trunk(project, mapping={})
                self.assertEqual(result.get("status"), "UNKNOWN")
                self.assertIsNone(result.get("repo"))
                self.assertIsNone(result.get("trunk"))
            with self.subTest(project=project, route=True):
                self.assertRouteUnknown(route_feat(project, mapping={}))

        partial = {"bridge": dict(trunk_map.DEFAULT_TRUNK_MAP["bridge"])}
        stickland_project, _ = _find_stickland_main(trunk_map.DEFAULT_TRUNK_MAP)
        missing = resolve_trunk(stickland_project, mapping=partial)
        self.assertEqual(missing.get("status"), "UNKNOWN")
        self.assertIsNone(missing.get("repo"))
        self.assertIsNone(missing.get("trunk"))


class TestS3ErrorMissingTrunkFailClosed(TrunkMapTestBase):
    def _full_existing_tuples(self, mapping):
        return {
            (entry["repo"], entry["trunk"]) for entry in mapping.values()
        }

    def _full_existing_strings(self, mapping):
        return {
            "%s@%s" % (entry["repo"], entry["trunk"])
            for entry in mapping.values()
        }

    def test_s3_validate_all_present_ok_with_tuple_or_string_existing(self):
        mapping = copy.deepcopy(trunk_map.DEFAULT_TRUNK_MAP)
        for existing in (
            self._full_existing_tuples(mapping),
            self._full_existing_strings(mapping),
        ):
            with self.subTest(existing_type=type(existing).__name__):
                result = validate_mapping(mapping, existing)
                self.assertIsInstance(result, dict)
                self.assertIs(result.get("ok"), True)
                self.assertEqual(list(result.get("codes", [])), [])

    def test_s3_any_missing_trunk_fails_closed_and_names_project(self):
        mapping = {
            "bridge": {"repo": BRIDGE_REPO, "trunk": BRIDGE_TRUNK},
            "ghostly": {
                "repo": "cozzy1141/ghost-repo",
                "trunk": "feature-missing",
            },
        }
        existing_tuple = {(BRIDGE_REPO, BRIDGE_TRUNK)}
        existing_string = {"%s@%s" % (BRIDGE_REPO, BRIDGE_TRUNK)}
        for existing in (existing_tuple, existing_string, set()):
            with self.subTest(existing=existing):
                result = validate_mapping(mapping, existing)
                self.assertIsInstance(result, dict)
                self.assertIs(result.get("ok"), False)
                self.assertIn("missing_trunk", _codes_text(result))
                self.assertIn("ghostly", _result_text(result))

    def test_s3_explicit_bad_default_style_entry_is_flagged(self):
        mapping = {
            "bridge": {"repo": BRIDGE_REPO, "trunk": BRIDGE_TRUNK},
            "stuck": {"repo": "stickland1101/helloworld-1", "trunk": "main"},
        }
        existing = {
            "%s@%s" % (BRIDGE_REPO, BRIDGE_TRUNK),
            "stickland1101/helloworld-1@feature-agent-test",
        }
        result = validate_mapping(mapping, existing)
        self.assertIs(result.get("ok"), False)
        self.assertIn("missing_trunk", _codes_text(result))
        self.assertIn("stuck", _result_text(result))


class TestS4WiringMappingReadAtEveryStage(TrunkMapTestBase):
    def test_s4_all_stages_read_passed_mapping_not_hardcoded(self):
        custom = {
            "zebra": {
                "repo": "cozzy1141/custom-repo",
                "trunk": "feature-zebra",
            },
            "legacy": {
                "repo": "stickland1101/other-repo",
                "trunk": "main",
            },
        }
        # resolve/route must follow custom mapping, not hardcoded project names.
        zebra = resolve_trunk("zebra", mapping=custom)
        self.assertEqual(zebra.get("status"), "mapped")
        self.assertEqual(zebra.get("repo"), "cozzy1141/custom-repo")
        self.assertEqual(zebra.get("trunk"), "feature-zebra")
        self.assertEqual(zebra.get("event"), "pipeline_trunk_mapped")
        self.assertEqual(
            _route_target(route_feat("zebra", mapping=custom)),
            ("cozzy1141/custom-repo", "feature-zebra"),
        )
        self.assertEqual(
            resolve_trunk("bridge", mapping=custom).get("status"), "UNKNOWN"
        )
        self.assertRouteUnknown(route_feat("bridge", mapping=custom))

        # validate + render also consume the same mapping object.
        existing = {
            "cozzy1141/custom-repo@feature-zebra",
            "stickland1101/other-repo@main",
        }
        validated = validate_mapping(custom, existing)
        self.assertIs(validated.get("ok"), True)
        self.assertEqual(list(validated.get("codes", [])), [])

        rendered = render_trunk_status(
            custom, heads={"zebra": "zebra-head-111", "legacy": "legacy-head-222"}
        )
        for needle in (
            "zebra",
            "cozzy1141/custom-repo",
            "feature-zebra",
            "zebra-head-111",
            "legacy",
            "stickland1101/other-repo",
            "main",
            "legacy-head-222",
        ):
            self.assertIn(needle, rendered)

    def test_s4_default_mapping_caller_chain_hits_mapping_each_round(self):
        mapping = trunk_map.DEFAULT_TRUNK_MAP
        existing = {
            "%s@%s" % (entry["repo"], entry["trunk"])
            for entry in mapping.values()
        }
        self.assertIs(validate_mapping(mapping, existing).get("ok"), True)
        for project, entry in mapping.items():
            with self.subTest(project=project):
                resolved = resolve_trunk(project)
                self.assertEqual(resolved.get("status"), "mapped")
                self.assertEqual(resolved.get("event"), "pipeline_trunk_mapped")
                self.assertEqual(
                    (resolved.get("repo"), resolved.get("trunk")),
                    (entry["repo"], entry["trunk"]),
                )
                self.assertEqual(
                    _route_target(route_feat(project)),
                    (entry["repo"], entry["trunk"]),
                )
        rendered = render_trunk_status(
            mapping, heads={project: "head-" + project for project in mapping}
        )
        for project, entry in mapping.items():
            self.assertIn(project, rendered)
            self.assertIn(entry["repo"], rendered)
            self.assertIn(entry["trunk"], rendered)
            self.assertIn("head-" + project, rendered)


class TestS5RegressionLegacySticklandMain(TrunkMapTestBase):
    def test_s5_old_stickland_main_path_unchanged(self):
        stickland_project, stickland_entry = _find_stickland_main(
            trunk_map.DEFAULT_TRUNK_MAP
        )
        result = resolve_trunk(stickland_project)
        self.assertEqual(result.get("status"), "mapped")
        self.assertEqual(result.get("trunk"), "main")
        self.assertEqual(result.get("repo"), stickland_entry["repo"])
        self.assertTrue(result.get("repo", "").startswith("stickland1101/"))
        self.assertEqual(
            _route_target(route_feat(stickland_project)),
            (stickland_entry["repo"], "main"),
        )

    def test_s5_explicit_legacy_main_mapping_still_routes_to_main(self):
        mapping = {
            "legacy": {
                "repo": "stickland1101/helloworld-1",
                "trunk": "main",
            }
        }
        result = resolve_trunk("legacy", mapping=mapping)
        self.assertEqual(result.get("status"), "mapped")
        self.assertEqual(result.get("trunk"), "main")
        self.assertEqual(result.get("repo"), "stickland1101/helloworld-1")
        self.assertEqual(result.get("event"), "pipeline_trunk_mapped")
        self.assertEqual(
            _route_target(route_feat("legacy", mapping=mapping)),
            ("stickland1101/helloworld-1", "main"),
        )


class TestS6BehaviorRenderDoubleTrunkHeads(TrunkMapTestBase):
    def test_s6_render_status_shows_every_project_repo_trunk_and_head(self):
        mapping = copy.deepcopy(trunk_map.DEFAULT_TRUNK_MAP)
        heads = {
            "bridge": "sha256:aaaabbbbccccdddd1111",
            "legacy": "sha256:eeeeffff000011112222",
        }
        _find_stickland_main(mapping)
        # Ensure the legacy heads fixture key exists for every stickland entry.
        for project, entry in list(mapping.items()):
            if (
                str(entry.get("repo", "")).startswith("stickland1101/")
                and entry.get("trunk") == "main"
            ):
                heads[project] = "sha256:eeeeffff000011112222"

        text = render_trunk_status(mapping, heads=heads)
        self.assertIsInstance(text, str)
        self.assertTrue(text.strip())
        for project, entry in mapping.items():
            self.assertIn(project, text)
            self.assertIn(entry["repo"], text)
            self.assertIn(entry["trunk"], text)
        self.assertIn("feature-bridge", text)
        self.assertIn("main", text)
        self.assertNotEqual(
            heads["bridge"], heads.get("legacy", ""), "double-trunk heads differ"
        )
        for project, head in heads.items():
            self.assertIn(head, text, "head for %s must be visible" % project)

    def test_s6_render_without_heads_still_identifies_both_trunks(self):
        mapping = copy.deepcopy(trunk_map.DEFAULT_TRUNK_MAP)
        text = render_trunk_status(mapping)
        self.assertIsInstance(text, str)
        bridge = mapping["bridge"]
        stickland_project, stickland = _find_stickland_main(mapping)
        for needle in (
            "bridge",
            bridge["repo"],
            bridge["trunk"],
            stickland_project,
            stickland["repo"],
            stickland["trunk"],
        ):
            self.assertIn(needle, text)


class TestS7LifecycleRegisterRemoveRestore(TrunkMapTestBase):
    def test_s7_register_remove_restore_answers_four_lifecycle_questions(self):
        # Who registers: caller invokes register_trunk (new dict, no mutation).
        base = copy.deepcopy(trunk_map.DEFAULT_TRUNK_MAP)
        base_before = copy.deepcopy(base)
        registered = register_trunk(
            base, "canary", "cozzy1141/helloworld-1", "feature-canary"
        )
        self.assertEqual(base, base_before, "register_trunk must not mutate input")
        self.assertNotIn("canary", base)
        self.assertEqual(
            resolve_trunk("canary", mapping=registered).get("status"), "mapped"
        )
        self.assertEqual(
            _route_target(route_feat("canary", mapping=registered)),
            ("cozzy1141/helloworld-1", "feature-canary"),
        )

        # Who removes: caller invokes remove_trunk (new dict, no mutation).
        removed = remove_trunk(registered, "canary")
        self.assertIn("canary", registered, "remove_trunk must not mutate input")
        self.assertNotIn("canary", removed)

        # After removal this project stops dispatch: UNKNOWN with no residual
        # target and no fake-alive mapped status.
        after_remove = resolve_trunk("canary", mapping=removed)
        self.assertEqual(after_remove.get("status"), "UNKNOWN")
        self.assertIsNone(after_remove.get("repo"))
        self.assertIsNone(after_remove.get("trunk"))
        self.assertRouteUnknown(route_feat("canary", mapping=removed))

        # Restore via register_trunk: routing resumes and old mapping untouched.
        restored = register_trunk(
            removed, "canary", "cozzy1141/helloworld-1", "feature-canary"
        )
        self.assertNotIn("canary", removed)
        after_restore = resolve_trunk("canary", mapping=restored)
        self.assertEqual(after_restore.get("status"), "mapped")
        self.assertEqual(after_restore.get("trunk"), "feature-canary")
        self.assertEqual(after_restore.get("event"), "pipeline_trunk_mapped")
        self.assertEqual(
            _route_target(route_feat("canary", mapping=restored)),
            ("cozzy1141/helloworld-1", "feature-canary"),
        )

    def test_s7_removing_existing_bridge_then_restoring_keeps_legacy_mapped(self):
        base = copy.deepcopy(trunk_map.DEFAULT_TRUNK_MAP)
        base_before = copy.deepcopy(base)
        stickland_project, stickland = _find_stickland_main(base)

        without_bridge = remove_trunk(base, "bridge")
        self.assertEqual(base, base_before)
        self.assertNotIn("bridge", without_bridge)
        self.assertEqual(
            resolve_trunk("bridge", mapping=without_bridge).get("status"),
            "UNKNOWN",
        )
        self.assertRouteUnknown(route_feat("bridge", mapping=without_bridge))
        # Removing one trunk does not disturb the other.
        legacy = resolve_trunk(stickland_project, mapping=without_bridge)
        self.assertEqual(legacy.get("status"), "mapped")
        self.assertEqual(legacy.get("trunk"), "main")

        restored = register_trunk(
            without_bridge, "bridge", BRIDGE_REPO, BRIDGE_TRUNK
        )
        self.assertNotIn("bridge", without_bridge)
        self.assertEqual(
            resolve_trunk("bridge", mapping=restored).get("status"), "mapped"
        )
        self.assertEqual(
            _route_target(route_feat("bridge", mapping=restored)),
            (BRIDGE_REPO, BRIDGE_TRUNK),
        )
        self.assertEqual(
            resolve_trunk(stickland_project, mapping=restored).get("repo"),
            stickland["repo"],
        )


class TestS8PresentationNeutralEmptyState(TrunkMapTestBase):
    def test_s8_empty_and_none_mapping_render_neutral_no_error_text(self):
        for mapping in ({}, None):
            with self.subTest(mapping=mapping):
                text = render_trunk_status(mapping)
                self.assertIsInstance(text, str)
                self.assertTrue(text.strip())
                self.assertIn("暂无", text)
                self.assertNotIn("Error", text)
                self.assertNotRegex(text, r"(?i)\berror\b")

    def test_s8_empty_mapping_with_empty_heads_stays_neutral(self):
        text = render_trunk_status({}, heads={})
        self.assertIsInstance(text, str)
        self.assertIn("暂无", text)
        self.assertNotIn("Error", text)
        self.assertNotRegex(text, r"(?i)\berror\b")


if __name__ == "__main__":
    unittest.main()

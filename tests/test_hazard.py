#!/usr/bin/env python3
"""HAZARD1 回归：分段指数 MLE、双窗收缩、校准、回放指标。"""

from __future__ import annotations

import math
import random
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import hazard as hz  # noqa: E402
import hazard_replay as replay  # noqa: E402
import hazard_synth as synth  # noqa: E402

FIXTURE = ROOT / "tests" / "fixtures" / "hazard_synthetic_20261203.jsonl"


def _params(**kw) -> hz.HazardParams:
    base = dict(
        log_h0=tuple(math.log(x) for x in synth.BASE_SHAPE_H0),
        betas=(0.0, 0.0, 0.0, 0.0),
    )
    base.update(kw)
    return hz.HazardParams(**base)


class SegmentTests(unittest.TestCase):
    def test_bounds_cover_full_timeline(self):
        self.assertEqual(hz.segment_bounds(0)[0], 0.0)
        self.assertEqual(hz.segment_bounds(4)[1], math.inf)
        for i in range(1, hz.N_SEGMENTS):
            self.assertEqual(hz.segment_bounds(i - 1)[1], hz.segment_bounds(i)[0])

    def test_segment_index_boundaries(self):
        self.assertEqual(hz.segment_index(0), 0)
        self.assertEqual(hz.segment_index(119.9), 0)
        self.assertEqual(hz.segment_index(120), 1)  # 右开区间
        self.assertEqual(hz.segment_index(1800), 4)
        self.assertEqual(hz.segment_index(10**9), 4)


class SurvivalTests(unittest.TestCase):
    def test_survival_and_cumhazard_consistency(self):
        p = _params()
        cov = (0.0, 0.5, 3.0, 10.0)
        for age in (0.0, 100.0, 600.0, 2000.0):
            for horizon in (300, 900, 3600):
                s = hz.survival(p, cov, age, horizon)
                c = hz.cumulative_hazard(p, cov, age + horizon) - hz.cumulative_hazard(
                    p, cov, age
                )
                self.assertAlmostEqual(s, math.exp(-c), places=10)
                self.assertGreaterEqual(s, 0.0)
                self.assertLessEqual(s, 1.0)

    def test_survival_monotone_in_horizon(self):
        p = _params()
        vals = [hz.survival(p, (0, 0.5, 3, 10), 0, h) for h in (60, 300, 900, 3600, 7200)]
        self.assertTrue(all(a >= b for a, b in zip(vals, vals[1:])))

    def test_eul_matches_numeric_integral(self):
        p = _params()
        cov = (1.0, 0.8, 4.0, 8.0)
        analytic = hz.expected_residual_life(p, cov, 0.0, 0.1)
        step = 5.0
        numeric = 0.0
        for i in range(0, 400000):
            numeric += hz.survival(p, cov, 0.0, i * step + step / 2.0, 0.1) * step
            if i * step > analytic * 30:
                break
        self.assertLess(abs(analytic - numeric) / analytic, 0.01)


class FitTests(unittest.TestCase):
    def test_recovers_piecewise_h0_from_events(self):
        true = synth.calibrated_params()
        rng = random.Random(7)
        rows = [
            hz.LeaseObservation(
                account="a",
                duration_s=synth.sample_event_time(true, (0, 0, 0, 0), 0.0, rng),
                event=True,
            )
            for _ in range(900)
        ]
        model = hz.fit_model(rows)
        for est, want in zip(model.params.h0, true.h0):
            self.assertLess(abs(math.log(est / want)), 0.35)

    def test_blend_uses_main_window_more_when_events_dominate(self):
        true = synth.calibrated_params()
        rng = random.Random(11)
        main = [
            hz.LeaseObservation(
                account="a",
                duration_s=synth.sample_event_time(true, (0, 0, 0, 0), 0.0, rng),
                event=True,
            )
            for _ in range(60)
        ]
        prior = [
            hz.LeaseObservation(
                account="a",
                duration_s=synth.sample_event_time(true, (0, 0, 0, 0), 0.0, rng),
                event=True,
            )
            for _ in range(600)
        ]
        heavy_main = hz.fit_model(main, prior, prior_strength_events=10)
        heavy_prior = hz.fit_model(main, prior, prior_strength_events=2000)
        self.assertGreater(heavy_main.blend_weight, heavy_prior.blend_weight)

    def test_frailty_shrinks_toward_zero_and_orders_accounts(self):
        true = synth.calibrated_params()
        rng = random.Random(13)
        rows = []
        for account, u in (("bad", 0.6), ("good", -0.6)):
            for _ in range(250):
                rows.append(
                    hz.LeaseObservation(
                        account=account,
                        duration_s=synth.sample_event_time(true, (0, 0, 0, 0), u, rng),
                        event=True,
                    )
                )
        model = hz.fit_model(rows, frailty_strength=50.0)
        self.assertGreater(model.u_for("bad"), model.u_for("good"))
        self.assertLess(model.u_for("bad"), 0.6)
        self.assertGreater(model.u_for("good"), -0.6)


class CalibrationTests(unittest.TestCase):
    def test_brier_orientation_is_survival(self):
        # 极端高危害：预测几乎必死；一半样本 100s 死、一半活到 10h。
        # 常数危害，使 p_survive(60m)=0.2。
        rate = math.log(1 / 0.2) / 3600.0
        params = hz.HazardParams(
            log_h0=(math.log(rate),) * hz.N_SEGMENTS,
            betas=(0.0,) * 4,
        )
        model = hz.HazardModel(
            params=params,
            main_fit=hz.FitResult(
                params=params,
                loglik=0.0,
                iterations=0,
                converged=True,
                events=0,
                censored=0,
                events_by_segment=(0,) * hz.N_SEGMENTS,
                exposure_by_segment=(0.0,) * hz.N_SEGMENTS,
            ),
            prior_fit=None,
            blend_weight=1.0,
        )
        rows = [
            hz.LeaseObservation(account="a", duration_s=100.0, event=True),
            hz.LeaseObservation(account="b", duration_s=100.0, event=True),
            hz.LeaseObservation(account="c", duration_s=36000.0, event=False),
        ]
        result = hz.calibrate(rows, model, horizons=(3600,))[0]
        self.assertEqual(result.n, 3)
        self.assertEqual(result.n_events, 2)
        self.assertAlmostEqual(result.base_rate, 1 / 3)  # 存活率，不是死亡率
        self.assertLess(result.brier, 0.3)
        self.assertGreater(result.brier, 0.2)

    def test_fixture_loads_and_parses_censoring(self):
        rows = hz.load_observations(FIXTURE)
        self.assertGreater(len(rows), 500)
        statuses = {"lost" if r.event else "stopped" for r in rows}
        self.assertEqual(statuses, {"lost", "stopped"})


class ReplayTests(unittest.TestCase):
    def _cfg(self) -> replay.ReplayConfig:
        return replay.ReplayConfig(
            horizon_s=6 * 3600.0,
            target_runtimes=2,
            session_rate_per_hour=30.0,
            max_starts_24h=8,
            max_hours_24h=8.0,
        )

    def test_deterministic_same_seed(self):
        model = hz.fit_model(hz.load_observations(FIXTURE))
        kw = dict(
            cfg=self._cfg(),
            true_params=synth.calibrated_params(),
            estimator=model,
            frailty=synth.true_frailty(5, seed=3),
            seed=42,
        )
        a = replay.run_once(policy="heuristic", **kw).metrics.as_dict()
        b = replay.run_once(policy="heuristic", **kw).metrics.as_dict()
        self.assertEqual(a, b)

    def test_metrics_are_bounded_and_budget_capped(self):
        model = hz.fit_model(hz.load_observations(FIXTURE))
        for policy in replay.POLICIES:
            m = replay.run_once(
                policy=policy,
                cfg=self._cfg(),
                true_params=synth.calibrated_params(),
                estimator=model,
                frailty=synth.true_frailty(5, seed=3),
                seed=5,
            ).metrics
            self.assertGreaterEqual(m.starts, 1)
            self.assertLessEqual(m.starts, m.starts_cap)
            self.assertLessEqual(m.hours_used, m.hours_cap + 1e-6)
            self.assertGreaterEqual(m.init_fail_rate, 0.0)
            self.assertLessEqual(m.init_fail_rate, 1.0)
            self.assertGreaterEqual(m.useful_hours_per_start, 0.0)
            self.assertLessEqual(m.ready_starts + m.init_failures, m.starts)

    def test_control_is_not_better_than_survival_ranking(self):
        model = hz.fit_model(hz.load_observations(FIXTURE))
        common = dict(
            cfg=self._cfg(),
            true_params=synth.calibrated_params(),
            estimator=model,
            frailty=synth.true_frailty(5, seed=3),
        )
        score = replay.run_once(policy="hazard_score", seed=9, **common).metrics
        control = replay.run_once(policy="hazard_last_control", seed=9, **common).metrics
        self.assertGreater(score.useful_hours_per_start, control.useful_hours_per_start)


class CovariateValidationTests(unittest.TestCase):
    def test_nonfinite_missing_and_wrong_dimension_are_rejected(self):
        params = _params()
        for index in range(len(hz.COVARIATES)):
            for value in (math.nan, math.inf, -math.inf, None, "x"):
                covariates = [0.0] * len(hz.COVARIATES)
                covariates[index] = value
                with self.subTest(index=index, value=value):
                    with self.assertRaises(hz.CovariateInputError):
                        hz.predict(params, covariates)
        for covariates in ((0.0, 0.0, 0.0), (0.0, 0.0, 0.0, 0.0, 0.0)):
            with self.subTest(covariates=covariates):
                with self.assertRaises(hz.CovariateInputError):
                    hz.predict(params, covariates)

    def test_out_of_domain_values_are_clamped_and_recorded(self):
        params = _params()
        raw = (-5.0, 9.0, 99.0, -2.0)
        prediction = hz.predict(params, raw, horizons=(900,))
        boundary = hz.predict(params, (0.0, 4.0, 16.0, 0.0), horizons=(900,))
        self.assertEqual(
            prediction.clamped,
            ("idle", "load", "n_sessions", "starts24"),
        )
        self.assertEqual(prediction.p_survive, boundary.p_survive)
        self.assertEqual(prediction.eul_s, boundary.eul_s)
        self.assertEqual(prediction.hazard_now, boundary.hazard_now)
        rendered = prediction.as_dict()
        self.assertEqual(rendered["p_survive_15m"], round(boundary.p_survive[900], 6))
        self.assertEqual(rendered["covariates_clamped"], list(prediction.clamped))

    def test_as_dict_omits_unrequested_horizons(self):
        prediction = hz.predict(_params(), (0.0, 0.0, 0.0, 0.0), horizons=(900,))
        rendered = prediction.as_dict()
        self.assertIn("p_survive_15m", rendered)
        self.assertNotIn("p_survive_5m", rendered)
        self.assertNotIn("p_survive_60m", rendered)

    def test_missing_row_covariates_are_fitted_at_known_column_mean(self):
        missing = hz.observation_from_row(
            {
                "account": "missing",
                "duration_s": 100.0,
                "status": "lost",
                "idle": None,
                "load": 0.0,
                "n_sessions": 2.0,
                "starts24": 4.0,
            }
        )
        known = hz.observation_from_row(
            {
                "account": "known",
                "duration_s": 100.0,
                "status": "stopped",
                "idle": 0.8,
                "load": 2.0,
                "n_sessions": 6.0,
                "starts24": 8.0,
            }
        )
        self.assertIsNotNone(missing)
        self.assertEqual(missing.missing_covariates, ("idle",))
        model = hz.fit_model([missing, known])
        self.assertAlmostEqual(model.params.scaler_mean[0], 0.8)
        # 缺失 idle 用列均值，故该行在标准化空间 idle=0，不是把 0 当作低危害输入。
        self.assertAlmostEqual(
            model.params.scaled(missing.covariates_with(model.params.scaler_mean))[0],
            0.0,
        )

    def test_model_round_trip_preserves_predictions(self):
        model = hz.fit_model(hz.load_observations(FIXTURE))
        restored = hz.HazardModel.from_dict(model.to_dict())
        covariates = (0.2, 0.8, 3.0, 7.0)
        self.assertEqual(
            model.predict(covariates, account="unknown").as_dict(),
            restored.predict(covariates, account="unknown").as_dict(),
        )


class ObservationAdapterTests(unittest.TestCase):
    def test_rotation_actions_become_censored_intervals(self):
        rows = [
            {"event": "rotation_action", "action": "CreateLease", "lease_id": "L1",
             "at": 1000.0, "backend": "colab-a"},
            {"event": "rotation_action", "action": "StopLease", "lease_id": "L1",
             "at": 2200.0},
            {"event": "rotation_action", "action": "CreateLease", "lease_id": "L2",
             "at": 3000.0, "backend": "colab-b"},
            {"event": "rotation_action", "action": "StopLease", "lease_id": "L2",
             "at": 4000.0},
        ]
        obs = hz.observations_from_rotation_actions(rows)
        self.assertEqual(len(obs), 2)
        self.assertTrue(all(not o.event for o in obs))
        self.assertAlmostEqual(obs[0].duration_s, 1200.0)

    def test_failed_status_is_not_a_lifetime_observation(self):
        row = {
            "account": "a",
            "duration_s": 90.0,
            "status": "failed",
            "event": True,
        }
        self.assertIsNone(hz.observation_from_row(row))

    def test_executor_events_skip_init_failure_reason(self):
        rows = [{"account": "a", "uptime_s": 90.0, "reason": "startup_failed"}]
        self.assertEqual(hz.observations_from_executor_events(rows), [])

    def test_executor_events_skip_planned_disconnect(self):
        rows = [
            {"account": "a", "uptime_s": 300.0, "reason": "normal_rotation"},
            {"account": "b", "uptime_s": 800.0, "reason": "runtime_died"},
        ]
        obs = hz.observations_from_executor_events(rows)
        self.assertEqual(len(obs), 1)
        self.assertEqual(obs[0].account, "b")
        self.assertTrue(obs[0].event)
        self.assertEqual(obs[0].missing_covariates, hz.COVARIATES)

    def test_rotation_adapter_registers_missing_covariates(self):
        rows = [
            {"event": "rotation_action", "action": "CreateLease", "lease_id": "L1",
             "at": 1000.0, "backend": "colab-a"},
            {"event": "rotation_action", "action": "StopLease", "lease_id": "L1",
             "at": 2200.0},
        ]
        obs = hz.observations_from_rotation_actions(rows)
        self.assertEqual(obs[0].missing_covariates, hz.COVARIATES)


if __name__ == "__main__":
    unittest.main()
import sys; sys.path.insert(0, "/tmp/u5-cnb-0303")
from u5_probe import cnb_core_hours, parse_plan_section9, verdict

# CNB: 6 uncensored samples median 7.5min x 8cpus = 1.0 core-h; remaining 15.22 -> 15 builds (doc median 7 incl censored >=6m17)
r = cnb_core_hours(samples_min=[6,8,8,7,7,9], cpus=8, used=144.78, quota=160)
assert abs(r["median_min"]-7.5)<1e-9, r
assert abs(r["core_h_per_build"]-7.5/60*8)<1e-9, r
assert abs(r["remaining_core_h"]-15.22)<1e-9, r
assert r["builds_remaining"]==15, r
assert abs(r["cpus2_core_h_per_build"]-7.5/60*2)<1e-9 and abs(r["cpus2_saving_pct"]-75.0)<1e-9, r
assert r["cpus2_wall_min"] is None  # UNKNOWN, never assume linear scaling

# missing data -> UNKNOWN, not 0
r2 = cnb_core_hours(samples_min=[], cpus=8, used=None, quota=160)
assert r2["core_h_per_build"] is None and r2["builds_remaining"] is None, r2

# PLAN section 9 parse
plan = "## 9. x\n[] Kaggle控制器重启后未自启(1448) - a\n[] colab-lab okx_sweep/heartbeat死租约WS404(1448) - b\n[] colab-lab gitcred死租约WS404循环(1448) - c\n## 10. y\n[] z\n"
items = parse_plan_section9(plan)
assert len(items)==3 and "Kaggle" in items[0], items

# stale evidence without live rows -> UNKNOWN, never PASS
assert verdict(evidence_age_days=8, live_rows=0)=="UNKNOWN_NEEDS_LIVE"
assert verdict(evidence_age_days=0, live_rows=3)=="PASS_CANDIDATE"
print("ALL PASS")

import json, sys, tempfile, pathlib
_root=pathlib.Path(__file__).resolve().parents[1]; sys.path.insert(0,str(_root)); sys.path.insert(0,str(_root/'harness'))
from harness import rotation as rot
from harness.rotation_controller import load_rotation_config, build_shadow_decision, _parse_build
# default off
assert rot.BuildConfig().enabled is False
assert rot.RotationConfig().build.enabled is False
# parse absent/false/true/nonbool
w=[]; assert _parse_build(None,w).enabled is False
assert _parse_build({"enabled":False},w).enabled is False
assert _parse_build({"enabled":True,"build_max":2},w).enabled is True
assert _parse_build({"enabled":"yes"},w).enabled is False and w
# load_rotation_config explicit false + absent
with tempfile.TemporaryDirectory() as d:
    p=pathlib.Path(d)/"rotation.json"
    p.write_text(json.dumps({"enabled":True,"build":{"enabled":False,"build_max":4}}))
    cfg,_,_=load_rotation_config(p, mapping_path=pathlib.Path(d)/"m.json")
    assert cfg.build.enabled is False and cfg.build.build_max==4, cfg.build
    p.write_text(json.dumps({"enabled":True}))
    cfg,_,_=load_rotation_config(p, mapping_path=pathlib.Path(d)/"m.json")
    assert cfg.build.enabled is False
# shadow decision: off never executes even with queue; on ensures capped
d=build_shadow_decision(rot.BuildConfig(enabled=False), queue_depth=10)
assert d["execute"] is False and d["ensure_build"]==0 and d["shadow"] is True, d
d=build_shadow_decision(rot.BuildConfig(enabled=True,build_max=4), queue_depth=10, build_active=3)
assert d["ensure_build"]==1 and d["execute"] is True, d
# executor kind guard
from harness.executor_lease import LeaseManager, LeaseError
import inspect
sig=inspect.signature(LeaseManager.create)
assert sig.parameters['kind'].default=='session'
print("ALL PASS")

"""ci-merge-ingest-bridge 最小实现.

CI/merge 结果事件化入 gate_events 的 shadow 通道:
- ci.ok=True 且 head_sha 对齐 expected_head_sha 才可判绿, workflow run success 不算绿
- 同 input_hash 只判一次, 样本未达阈值不提前转正
- bridge 故障时回退 keeper 本地判读, 差分入冲突队列, broker 来源红线拒判
- legacy_harvest 保持旧收割口径且不写事件
- 一行汇报中性降级, 差分>0 才提示 red 并带数值
"""
from dataclasses import dataclass


@dataclass(frozen=True)
class CiObservation:
    row_id: str = ""
    run_id: str = ""
    head_sha: str = ""
    expected_head_sha: str = ""
    ci_ok: object = None
    workflow_conclusion: str = ""
    keeper_verdict: str = "red"
    input_hash: str = ""
    source: str = "keeper"


class CiMergeIngest:
    def __init__(self, bridge_down=False):
        self.bridge_down = bool(bridge_down)
        self.events = []
        self.gate_events = self.events
        self.evidence_events = self.events
        self.conflict_queue = []
        self.conflicts = self.conflict_queue
        self.diffs = []
        self.sample_count = 0
        self.seen_input_hash = set()
        self.sources = {}
        self.epoch = 0

    # ---------- 判读 ----------
    def _judge(self, obs):
        head_ok = (obs.head_sha and obs.head_sha == obs.expected_head_sha)
        ci_ok = obs.ci_ok is True
        if ci_ok and head_ok:
            return "green"
        return "red"

    @staticmethod
    def _result(verdict, flags=None, reason=""):
        return {
            "verdict": verdict,
            "flags": list(flags or []),
            "reason": reason,
        }

    def ingest(self, obs):
        # 红线: broker 只传输/鉴权, judge 不进 broker
        if str(obs.source).lower() == "broker":
            return self._result(
                "red",
                flags=["redline_rejected"],
                reason="broker_redline_judge_refused",
            )

        # 同 input_hash 只判一次 (不新增事件/样本)
        key = obs.input_hash
        if key and key in self.seen_input_hash:
            return self._result(
                obs.keeper_verdict,
                flags=["deduped"],
                reason="duplicate_input_hash_deduped",
            )

        # bridge 故障域隔离: 回退 keeper 本地判读, 仍记事件
        if self.bridge_down:
            verdict = obs.keeper_verdict
            flags = ["fallback_to_keeper"]
            reason = "bridge_down_fallback_to_keeper"
            if key:
                self.seen_input_hash.add(key)
            self._record_event(obs, verdict)
            self.sample_count += 1
            return self._result(verdict, flags=flags, reason=reason)

        verdict = self._judge(obs)
        if key:
            self.seen_input_hash.add(key)

        if verdict != obs.keeper_verdict:
            diff = {
                "row_id": obs.row_id,
                "run_id": obs.run_id,
                "input_hash": obs.input_hash,
                "keeper_verdict": obs.keeper_verdict,
                "new_verdict": verdict,
                "verdicts": [obs.keeper_verdict, verdict],
            }
            self.diffs.append(diff)
            self.conflict_queue.append(diff)

        self._record_event(obs, verdict)
        self.sample_count += 1
        return self._result(verdict, reason="ci_probe_shadow_judged")

    def _record_event(self, obs, verdict):
        self.events.append({
            "event": "ci_merge_ingest_event",
            "table": "gate_events",
            "surface": "gate_events",
            "row_id": obs.row_id,
            "run_id": obs.run_id,
            "head_sha": obs.head_sha,
            "expected_head_sha": obs.expected_head_sha,
            "ci_ok": obs.ci_ok,
            "workflow_conclusion": obs.workflow_conclusion,
            "keeper_verdict": obs.keeper_verdict,
            "verdict": verdict,
            "input_hash": obs.input_hash,
            "source": obs.source,
        })

    # ---------- 影子对账/转正 ----------
    def shadow_compare(self):
        return {"diffs": list(self.diffs)}

    def promote_ready(self, min_samples=3):
        return self.sample_count >= int(min_samples) and not self.diffs

    # ---------- 生产入口 / 一行汇报 ----------
    def keeper_tick(self, observations):
        for obs in observations:
            self.ingest(obs)
        return {
            "sample_count": self.sample_count,
            "diff_count": len(self.diffs),
            "phase": "shadow",
        }

    def legacy_harvest(self, observations):
        return {obs.row_id: obs.keeper_verdict for obs in observations}

    def render_line(self):
        diffs = len(self.diffs)
        if self.bridge_down:
            state = "degraded=bridge_down fallback_to_keeper"
        elif diffs > 0:
            state = "status=red alert"
        elif self.sample_count == 0:
            state = "state=empty 无样本"
        else:
            state = "status=neutral"
        return (
            "ci-merge-ingest-bridge phase=shadow samples=%d diffs=%d %s"
            % (self.sample_count, diffs, state)
        )

    # ---------- 来源生命周期 ----------
    def register_source(self, source, registered_by, resume_path):
        record = {
            "source": source,
            "registered_by": registered_by,
            "removed_by": None,
            "resume_path": resume_path,
        }
        self.sources[source] = {
            "registered_by": registered_by,
            "resume_path": resume_path,
        }
        return record

    def unregister_source(self, source, removed_by):
        meta = self.sources.get(source, {})
        record = {
            "source": source,
            "registered_by": meta.get("registered_by"),
            "removed_by": removed_by,
            "resume_path": meta.get("resume_path"),
        }
        if source in self.sources:
            self.sources[source]["removed_by"] = removed_by
        return record

    def recover(self, epoch):
        self.epoch = epoch
        # epoch 恢复后重新对齐基线, 零差
        self.diffs = []
        self.conflict_queue.clear()
        return {"epoch": self.epoch, "diff_count": 0}

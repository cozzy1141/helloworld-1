"""ci-merge-ingest-bridge 实现 (shadow 通道).

CI/merge 结果事件化入 gate_events:
- ci.ok=True 且 head_sha 对齐 expected_head_sha 才判绿; run success 不算绿
- 同 input_hash 只判一次, 样本未达阈值不提前转正
- bridge 故障回退 keeper 本地判读; 差分入冲突队列; broker 来源红线拒判
- legacy_harvest 保持旧收割口径且不写事件
- 一行汇报中性降级, 差分>0 才红并带数值
"""
from dataclasses import dataclass

GREEN = "green"
RED = "red"
EVENT_KIND = "ci_merge_ingest_event"
BRIDGE_ID = "ci-merge-ingest-bridge"


@dataclass(frozen=True)
class CiObservation:
    row_id: str = ""
    run_id: str = ""
    head_sha: str = ""
    expected_head_sha: str = ""
    ci_ok: object = None
    workflow_conclusion: str = ""
    keeper_verdict: str = RED
    input_hash: str = ""
    source: str = "keeper"


def _result(verdict, flags=(), reason=""):
    return {"verdict": verdict, "flags": list(flags), "reason": reason}


class CiMergeIngest:
    def __init__(self, bridge_down=False):
        self.bridge_down = bool(bridge_down)
        self.events = self.gate_events = self.evidence_events = []
        self.conflict_queue = self.conflicts = []
        self.diffs = self.conflict_queue
        self.sample_count = 0
        self.seen_input_hash = set()
        self.sources = {}
        self.epoch = 0

    # ---------- 判读 ----------
    @staticmethod
    def _judge(obs):
        head_ok = bool(obs.head_sha) and obs.head_sha == obs.expected_head_sha
        return GREEN if obs.ci_ok is True and head_ok else RED

    def _remember(self, key):
        if key:
            self.seen_input_hash.add(key)

    def _record_event(self, obs, verdict):
        self.events.append({
            "event": EVENT_KIND,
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
        self.sample_count += 1

    def _record_diff(self, obs, verdict):
        self.conflict_queue.append({
            "row_id": obs.row_id,
            "run_id": obs.run_id,
            "input_hash": obs.input_hash,
            "keeper_verdict": obs.keeper_verdict,
            "new_verdict": verdict,
            "verdicts": [obs.keeper_verdict, verdict],
        })

    def ingest(self, obs):
        # 红线: broker 只传输/鉴权, judge 不进 broker
        if str(obs.source).lower() == "broker":
            return _result(RED, ["redline_rejected"],
                           "broker_redline_judge_refused")

        # 同 input_hash 只判一次 (不新增事件/样本)
        key = obs.input_hash
        if key and key in self.seen_input_hash:
            return _result(obs.keeper_verdict, ["deduped"],
                           "duplicate_input_hash_deduped")

        self._remember(key)
        if self.bridge_down:
            # bridge 故障域隔离: 回退 keeper 本地判读, 仍记事件
            verdict = obs.keeper_verdict
            flags, reason = ["fallback_to_keeper"], "bridge_down_fallback_to_keeper"
        else:
            verdict = self._judge(obs)
            flags, reason = (), "ci_probe_shadow_judged"
            if verdict != obs.keeper_verdict:
                self._record_diff(obs, verdict)

        self._record_event(obs, verdict)
        return _result(verdict, flags, reason)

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
        return "%s phase=shadow samples=%d diffs=%d %s" % (
            BRIDGE_ID, self.sample_count, diffs, state)

    # ---------- 来源生命周期 ----------
    @staticmethod
    def _source_record(source, meta, removed_by):
        return {
            "source": source,
            "registered_by": meta.get("registered_by"),
            "removed_by": removed_by,
            "resume_path": meta.get("resume_path"),
        }

    def register_source(self, source, registered_by, resume_path):
        meta = {
            "registered_by": registered_by,
            "resume_path": resume_path,
        }
        self.sources[source] = meta
        return self._source_record(source, meta, None)

    def unregister_source(self, source, removed_by):
        meta = self.sources.get(source, {})
        if source in self.sources:
            self.sources[source]["removed_by"] = removed_by
        return self._source_record(source, meta, removed_by)

    def recover(self, epoch):
        self.epoch = epoch
        # epoch 恢复后重新对齐基线, 零差
        self.diffs.clear()
        return {"epoch": self.epoch, "diff_count": 0}

"""In-memory merge queue decision contract.

Minimal implementation of the frozen contract exercised by
scripts/session_actions/merge_queue/test_merge_queue.py.  It serializes
green candidates on one trunk, kicks toxic (combination-red) candidates,
records pipeline_merged events on the persistent event surface, and exposes
the neutral queue presentation plus lifecycle source metadata.
"""


class Candidate(object):
    """A pull-request candidate entering the merge queue."""

    def __init__(self, pr, trunk, head_sha, combination_red=False):
        self.pr = pr
        self.trunk = trunk
        self.head_sha = head_sha
        self.combination_red = bool(combination_red)
        self.state = "queued"

    def __repr__(self):
        return "Candidate(pr=%r, trunk=%r, state=%r)" % (
            self.pr, self.trunk, self.state)


class MergeQueue(object):
    """Serial combination gate for a single trunk."""

    def __init__(self, queue_id, trunk, event_sink=None):
        self.queue_id = queue_id
        self.trunk = trunk
        self.event_sink = event_sink
        self.events = []
        self.gate_events = []
        self._history = []
        self._disabled = False
        self._source = None

    # -- queue membership -------------------------------------------------
    def enqueue(self, candidate):
        self._history.append(candidate)
        if candidate.state not in ("merged", "kicked_red"):
            candidate.state = "queued"
        return candidate

    def _pending(self):
        return [c for c in self._history if c.state == "queued"]

    # -- decision ---------------------------------------------------------
    def decide(self):
        pending = self._pending()
        if self._disabled:
            return [{"pr": c.pr, "action": "waiting"} for c in pending]

        actions = []
        merged_this_cycle = False
        for candidate in pending:
            if candidate.combination_red:
                candidate.state = "kicked_red"
                actions.append({
                    "pr": candidate.pr,
                    "action": "kick",
                    "reason": "combination red",
                    "state": candidate.state,
                })
            elif not merged_this_cycle:
                candidate.state = "merged"
                self._emit_merged(candidate)
                actions.append({
                    "pr": candidate.pr,
                    "action": "merge",
                    "state": candidate.state,
                })
                merged_this_cycle = True
            else:
                candidate.state = "queued"
                actions.append({
                    "pr": candidate.pr,
                    "action": "rebase_reverify",
                    "state": candidate.state,
                })
        return actions

    def manual_merge(self, candidate):
        if candidate not in self._history:
            self._history.append(candidate)
        candidate.state = "merged"
        event = self._emit_merged(candidate)
        return event

    def _emit_merged(self, candidate):
        event = {
            "event": "pipeline_merged",
            "queue_id": self.queue_id,
            "trunk": candidate.trunk,
            "pr": candidate.pr,
            "head_sha": candidate.head_sha,
            "state": "merged",
        }
        self.events.append(event)
        self.gate_events.append(dict(event))
        if callable(self.event_sink):
            self.event_sink(dict(event))
        return event

    # -- presentation -----------------------------------------------------
    def render_queue(self):
        if not self._history:
            return "queue %s: empty (空)" % self.queue_id
        lines = ["queue %s (%s):" % (self.queue_id, self.trunk)]
        for candidate in self._history:
            lines.append("#%s %s %s" % (
                candidate.pr, candidate.state, candidate.head_sha))
        return "\n".join(lines)

    # -- lifecycle --------------------------------------------------------
    def register_source(self, source, registered_by, resume_path):
        self._source = {
            "source": source,
            "registered_by": registered_by,
            "disabled_by": None,
            "resume_path": resume_path,
        }
        return dict(self._source)

    def disable(self, disabled_by, reason=None):
        self._disabled = True
        if self._source is not None:
            self._source["disabled_by"] = disabled_by
            self._source["disable_reason"] = reason
            return dict(self._source)
        return {
            "source": None,
            "registered_by": None,
            "disabled_by": disabled_by,
            "resume_path": None,
            "disable_reason": reason,
        }

    def enable(self):
        self._disabled = False
        return {"enabled": True, "source": self._source}

    def unregister_source(self, source):
        record = dict(self._source) if self._source is not None else {
            "source": source,
            "registered_by": None,
            "disabled_by": None,
            "resume_path": None,
        }
        self._source = None
        return record

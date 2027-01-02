"""In-memory merge queue decision contract.

Minimal implementation of the frozen contract exercised by
scripts/session_actions/merge_queue/test_merge_queue.py.  It serializes
green candidates on one trunk, kicks toxic (combination-red) candidates,
records pipeline_merged events on the persistent event surface, and exposes
the neutral queue presentation plus lifecycle source metadata.
"""

TERMINAL_STATES = ("merged", "kicked_red")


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
        if candidate.state not in TERMINAL_STATES:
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
        merged = False
        for candidate in pending:
            if candidate.combination_red:
                candidate.state = "kicked_red"
                actions.append(self._action(candidate, "kick",
                                            reason="combination red"))
            elif merged:
                actions.append(self._action(candidate, "rebase_reverify"))
            else:
                candidate.state = "merged"
                self._emit_merged(candidate)
                actions.append(self._action(candidate, "merge"))
                merged = True
        return actions

    @staticmethod
    def _action(candidate, action, **extra):
        record = {"pr": candidate.pr, "action": action,
                  "state": candidate.state}
        record.update(extra)
        return record

    def manual_merge(self, candidate):
        if candidate not in self._history:
            self._history.append(candidate)
        candidate.state = "merged"
        return self._emit_merged(candidate)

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
    @staticmethod
    def _source_record(source):
        return {
            "source": source,
            "registered_by": None,
            "disabled_by": None,
            "resume_path": None,
        }

    def register_source(self, source, registered_by, resume_path):
        self._source = self._source_record(source)
        self._source.update(registered_by=registered_by,
                            resume_path=resume_path)
        return dict(self._source)

    def disable(self, disabled_by, reason=None):
        self._disabled = True
        record = self._source if self._source is not None \
            else self._source_record(None)
        record.update(disabled_by=disabled_by, disable_reason=reason)
        return dict(record)

    def enable(self):
        self._disabled = False
        return {"enabled": True, "source": self._source}

    def unregister_source(self, source):
        record = self._source if self._source is not None \
            else self._source_record(source)
        self._source = None
        return dict(record)

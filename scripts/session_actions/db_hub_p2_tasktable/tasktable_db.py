"""task-table DB 真相 + epoch 栅栏 + 快照降级最小实现.

change_kind=infra. 仅实现 task-table DB 真相契约, 生产 caller keeper tick
由 keeper 侧接线.
"""
import copy


DB_SIZE_LIMIT = 2_000_000_000
DF_PCT_LIMIT = 70


class TaskTableTruth:
    """task-table 真相源状态机 (file -> db -> snapshot_degraded -> db)."""

    def __init__(self, rows, epoch=1):
        rows = copy.deepcopy(rows or {})
        self.epoch = epoch
        self._epoch = epoch
        self._file_rows = copy.deepcopy(rows)
        self._db_rows = copy.deepcopy(rows)
        self._snapshot = copy.deepcopy(rows)
        self._file_history = {epoch: copy.deepcopy(rows)}
        self._source = "file"
        self.db_status = "OK"
        self._degraded = False
        self.db_stale = False
        self._conflict_queue = []
        self._events = []
        self._writers = {}
        self._overlimit = {"alert": False, "db_bytes": 0, "df_pct": 0}
        self._registered_by = None
        self._removed_by = None
        self._degraded_presentation = None

    # -- helpers ---------------------------------------------------------
    def _rows_for_source(self):
        if self._degraded or self._source == "snapshot":
            return self._snapshot
        if self._source == "file":
            return self._file_rows
        return self._db_rows

    def _emit(self, event):
        self._events.append(event)
        return event

    # -- truth source / epoch -------------------------------------------
    def truth_source(self):
        if self._degraded:
            return "snapshot"
        return self._source

    def switch_to_db(self, epoch):
        self.epoch = epoch
        self._epoch = epoch
        self._source = "db"
        self._degraded = False
        self.db_status = "OK"
        event = self._emit(
            {
                "event": "tasktable_epoch_fence",
                "keyword": "tasktable_epoch_fence tasktable_db_truth",
                "evidence": "tasktable_epoch_fence tasktable_db_truth",
                "epoch": epoch,
                "new_epoch": epoch,
                "truth_source": "db",
            }
        )
        return {
            "accepted": True,
            "ok": True,
            "epoch": epoch,
            "new_epoch": epoch,
            "truth_source": "db",
            "tasktable_epoch_fence": True,
            "tasktable_db_truth": True,
            "event": event,
        }

    def rollback(self, epoch):
        self.epoch = epoch
        self._epoch = epoch
        self._source = "file"
        self._degraded = False
        self.db_status = "STALE"
        self.db_stale = True
        if epoch in self._file_history:
            self._file_rows = copy.deepcopy(self._file_history[epoch])
        self._emit(
            {
                "event": "epoch_rollback",
                "epoch": epoch,
                "truth_source": "file",
                "db_stale": True,
            }
        )
        return {
            "accepted": True,
            "ok": True,
            "epoch": epoch,
            "truth_source": "file",
            "db_stale": True,
            "stale": True,
        }

    # -- writes ----------------------------------------------------------
    def write(self, row_id, row, epoch=None):
        if epoch is not None and epoch != self._epoch:
            return {
                "accepted": False,
                "ok": False,
                "reason": "epoch_fence: write epoch %s rejected at current epoch %s"
                % (epoch, self._epoch),
                "epoch": epoch,
                "current_epoch": self._epoch,
            }

        target = self._file_rows if self._source == "file" else self._db_rows
        current = target.get(row_id, {})
        incoming = copy.deepcopy(row or {})

        if "base_version" in incoming:
            base_version = incoming.get("base_version")
            current_version = current.get("version")
            if base_version != current_version:
                entry = {
                    "row_id": row_id,
                    "base_version": base_version,
                    "current_version": current_version,
                    "incoming": copy.deepcopy(incoming),
                    "current": copy.deepcopy(current),
                    "base": copy.deepcopy(current),
                    "status": "unresolved",
                }
                self._conflict_queue.append(entry)
                self._emit(
                    {
                        "event": "conflict_queued",
                        "row_id": row_id,
                        "base_version": base_version,
                        "current_version": current_version,
                    }
                )
                return {
                    "accepted": False,
                    "ok": False,
                    "conflict": True,
                    "reason": "conflict: base_version mismatch queued for CAS",
                    "entry": entry,
                }

        persisted = copy.deepcopy(incoming)
        persisted.pop("base_version", None)
        target[row_id] = persisted
        if self._source == "file":
            self._file_history[self._epoch] = copy.deepcopy(self._file_rows)
        else:
            self._snapshot[row_id] = copy.deepcopy(persisted)

        return {
            "accepted": True,
            "ok": True,
            "row_id": row_id,
            "row": copy.deepcopy(persisted),
            "truth_source": self._source,
        }

    # -- limits ----------------------------------------------------------
    def overlimit(self, db_bytes, df_pct):
        triggered = db_bytes > DB_SIZE_LIMIT or df_pct > DF_PCT_LIMIT
        self._overlimit = {
            "alert": triggered,
            "triggered": triggered,
            "overlimit": triggered,
            "db_bytes": db_bytes,
            "df_pct": df_pct,
        }
        reason = ""
        if triggered:
            reason = (
                "overlimit alert: db_bytes=%s df_pct=%s (limit db_bytes>%s or df_pct>%s)"
                % (db_bytes, df_pct, DB_SIZE_LIMIT, DF_PCT_LIMIT)
            )
            self._emit(
                {
                    "event": "overlimit_alert",
                    "db_bytes": db_bytes,
                    "df_pct": df_pct,
                }
            )
        return {
            "alert": triggered,
            "triggered": triggered,
            "overlimit": triggered,
            "is_alert": triggered,
            "db_bytes": db_bytes,
            "df_pct": df_pct,
            "reason": reason,
        }

    # -- tick / read / recover ------------------------------------------
    def tick(self, broker_down=False):
        if broker_down:
            self._degraded = True
            self.db_status = "UNKNOWN"
            self._source = "snapshot"
            self._emit(
                {
                    "event": "snapshot_degraded",
                    "keyword": "snapshot_degraded",
                    "db_status": "UNKNOWN",
                    "reason": "broker_down",
                }
            )
            return {
                "ok": False,
                "db_status": "UNKNOWN",
                "truth_source": "snapshot_degraded",
                "snapshot_degraded": True,
                "rows": len(self._snapshot),
            }
        self.db_status = "OK" if not self._degraded else self.db_status
        return {
            "ok": True,
            "db_status": self.db_status,
            "truth_source": self.truth_source(),
            "epoch": self._epoch,
        }

    def keeper_tick(self, broker_down=False):
        self.tick(broker_down=broker_down)
        line = self.render_line()
        return {
            "ok": not broker_down,
            "epoch": self._epoch,
            "truth_source": self.truth_source(),
            "line": line,
        }

    def read(self, row_id=None):
        rows = self._rows_for_source()
        if row_id is None:
            return copy.deepcopy(rows)
        if row_id in rows:
            return copy.deepcopy(rows[row_id])
        return None

    def recover(self, epoch=None):
        rec = self.reconcile()
        diffs = []
        if isinstance(rec, dict):
            diffs = rec.get("diffs", [])
        elif isinstance(rec, list):
            diffs = rec
        if diffs:
            return {
                "accepted": False,
                "ok": False,
                "recovered": False,
                "reason": "reconcile_not_zero",
                "diffs": diffs,
                "truth_source": self.truth_source(),
            }
        if epoch is not None:
            self.epoch = epoch
            self._epoch = epoch
        self._source = "db"
        self._degraded = False
        self.db_status = "OK"
        self._snapshot = copy.deepcopy(self._db_rows)
        return {
            "accepted": True,
            "ok": True,
            "recovered": True,
            "epoch": self._epoch,
            "truth_source": "db",
        }

    # -- reconcile / snapshot -------------------------------------------
    def reconcile(self):
        diffs = []
        all_ids = sorted(set(self._snapshot) | set(self._db_rows))
        for row_id in all_ids:
            snap = self._snapshot.get(row_id)
            db = self._db_rows.get(row_id)
            if snap != db:
                diffs.append(
                    {
                        "row_id": row_id,
                        "reason": "snapshot_db_mismatch",
                        "snapshot": copy.deepcopy(snap),
                        "db": copy.deepcopy(db),
                    }
                )
        total = len(all_ids)
        return {
            "diffs": diffs,
            "mismatches": len(diffs),
            "candidate": total,
            "candidates": total,
            "applied": total - len(diffs),
            "unknown": 0,
            "skipped": 0,
            "zero_diff": not diffs,
        }

    def export_snapshot(self):
        return copy.deepcopy(self._snapshot)

    def db_rows(self):
        return copy.deepcopy(self._db_rows)

    def file_rows(self):
        return copy.deepcopy(self._file_rows)

    def conflict_queue(self):
        return self._conflict_queue

    def events(self):
        return self._events

    def status(self):
        return {
            "epoch": self._epoch,
            "truth_source": self.truth_source(),
            "db_status": self.db_status,
            "degraded": self._degraded,
            "snapshot_degraded": self._degraded,
            "stale": self.db_stale,
            "conflicts": len(self._conflict_queue),
            "overlimit": bool(self._overlimit.get("alert")),
        }

    # -- lifecycle -------------------------------------------------------
    def register_writer(self, name):
        self._writers[name] = True
        self._registered_by = name
        self._emit(
            {
                "event": "writer_registered",
                "registered_by": name,
                "epoch": self._epoch,
            }
        )
        return {
            "accepted": True,
            "ok": True,
            "registered_by": name,
            "epoch": self._epoch,
        }

    def unregister_writer(self, name):
        self._writers.pop(name, None)
        self._removed_by = name
        self._degraded = True
        self._source = "snapshot"
        self.db_status = "UNKNOWN"
        self._degraded_presentation = "snapshot_degraded"
        self._emit(
            {
                "event": "writer_unregistered",
                "removed_by": name,
                "degraded_presentation": "snapshot_degraded",
            }
        )
        return {
            "accepted": True,
            "ok": True,
            "removed_by": name,
            "degraded_presentation": "snapshot_degraded",
            "snapshot_degraded": True,
            "resume_path": "recover(epoch) then switch_to_db epoch",
        }

    # -- presentation ----------------------------------------------------
    def render_line(self):
        rec = self.reconcile()
        if self._degraded:
            db_part = "DB=UNKNOWN truth_source=snapshot_degraded snapshot_degraded"
        else:
            db_part = "DB=%s truth_source=%s" % (
                self.db_status,
                self._source,
            )
        row_count = len(self._rows_for_source())
        parts = [
            db_part,
            "epoch=%s" % self._epoch,
            "rows=%s" % row_count,
            "candidate=%s" % rec.get("candidate", 0),
            "applied=%s" % rec.get("applied", 0),
            "unknown=%s" % rec.get("unknown", 0),
            "skipped=%s" % rec.get("skipped", 0),
            "mismatch=%s" % rec.get("mismatches", 0),
        ]
        conflicts = len(self._conflict_queue)
        if conflicts:
            parts.append("alert=RED conflict=%s" % conflicts)
        if self._overlimit.get("alert"):
            parts.append(
                "alert=RED overlimit db_bytes=%s df_pct=%s"
                % (
                    self._overlimit.get("db_bytes"),
                    self._overlimit.get("df_pct"),
                )
            )
        return " | ".join(parts)

"""排队取消三路守卫参考实现 (U3 §3.2, 2026-12-25)。

三语义:
1. 取消传播: queued 立即 cancelled; claimed/running 置 cancel_requested 并
   on_cancel 通知一次, worker 轮询 cancel_requested() 后 ack 落 cancelled。
2. 重复取消幂等: 同任务多次 cancel/ack 返回同状态 changed=False, 不重复通知、
   不重复释放槽; 未知/已 done 取消为显式 no-op。
3. 取消后不复活/不占槽: cancelled 为墓碑终态, enqueue/claim/heartbeat 一律
   拒绝; 槽只释放一次给下一个 queued; to_dict/from_dict 落盘抗重启复活。
移植口径: bridge lane queue / task-tracking 状态机同语义; 取消须与 claim CAS
同事务/同锁, 墓碑保留期 >= 任务追踪保留期, 禁以删除行代替墓碑。
"""
TERMINAL = ("cancelled", "done")

class QueueCancelGuard:
    def __init__(self, capacity=0, on_cancel=None):  # capacity 0=不限(仅测语义)
        self.capacity = capacity
        self.on_cancel = on_cancel
        self._state = {}   # tid -> queued|running|cancel_requested|cancelled|done
        self._order = []   # enqueue order

    def enqueue(self, tid):
        if tid in self._state:      # 含墓碑: 已知任务永不重入队
            return False
        self._state[tid] = "queued"; self._order.append(tid); return True

    def slots_used(self):
        return sum(1 for s in self._state.values() if s in ("running", "cancel_requested"))

    def queue_depth(self):
        return sum(1 for s in self._state.values() if s == "queued")

    def admit(self):
        out = []
        for tid in self._order:
            if self.capacity and self.slots_used() >= self.capacity:
                break
            if self._state[tid] == "queued":
                self._state[tid] = "running"; out.append(tid)
        return out

    def claim(self, tid):
        if self._state.get(tid) != "queued":
            return False
        self._state[tid] = "running"; return True

    def heartbeat(self, tid):
        return self._state.get(tid) == "running"

    def state(self, tid):
        return self._state.get(tid, "unknown")

    def cancel_requested(self, tid):
        return self._state.get(tid) == "cancel_requested"

    def cancel(self, tid):
        s = self._state.get(tid)
        if s is None:
            return {"state": "unknown", "changed": False}
        if s in TERMINAL or s == "cancel_requested":
            return {"state": s, "changed": False}          # 幂等
        new = "cancelled" if s == "queued" else "cancel_requested"
        self._state[tid] = new
        if self.on_cancel:
            self.on_cancel(tid, new)                        # 只通知一次
        return {"state": new, "changed": True}

    def worker_ack_cancel(self, tid):
        if self._state.get(tid) == "cancel_requested":
            self._state[tid] = "cancelled"; return True     # 槽在此释放一次
        return False                                        # 重复 ack no-op

    def complete(self, tid):
        if self._state.get(tid) == "running":
            self._state[tid] = "done"; return True
        return False

    def to_dict(self):
        return {"capacity": self.capacity, "order": list(self._order),
                "state": dict(self._state)}

    @classmethod
    def from_dict(cls, d, on_cancel=None):
        g = cls(capacity=d.get("capacity", 0), on_cancel=on_cancel)
        g._order = list(d["order"]); g._state = dict(d["state"])
        return g

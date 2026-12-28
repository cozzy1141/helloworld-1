#!/usr/bin/env python3
"""Dead-lease WS404 circuit breaker: single state function (blue step).
Threshold consecutive 404s -> circuit open, evict lease, cooldown suppresses retries.
"""
from dataclasses import dataclass, field

@dataclass
class LeaseCircuit:
    threshold: int = 3
    cooldown_s: float = 600.0
    consecutive_404: dict = field(default_factory=dict)
    open_until: dict = field(default_factory=dict)
    evicted: set = field(default_factory=set)
    retry_count: dict = field(default_factory=dict)

    def record(self, lease_id: str, status: int, now: float) -> dict:
        """Return action: retry|circuit_open|suppressed|ok. 404 on retired/dead lease counts."""
        if lease_id in self.evicted and now < self.open_until.get(lease_id, 0):
            return {"action": "suppressed", "lease": lease_id, "retry_growth": 0}
        if status == 404:
            n = self.consecutive_404.get(lease_id, 0) + 1
            self.consecutive_404[lease_id] = n
            self.retry_count[lease_id] = self.retry_count.get(lease_id, 0) + 1
            if n >= self.threshold:
                self.evicted.add(lease_id)
                self.open_until[lease_id] = now + self.cooldown_s
                return {"action": "circuit_open", "lease": lease_id, "evicted": True,
                        "cooldown_until": self.open_until[lease_id]}
            return {"action": "retry", "lease": lease_id, "consecutive_404": n}
        if isinstance(status,int) and 200 <= status < 300:
            self.consecutive_404.pop(lease_id, None)
            return {"action": "ok", "lease": lease_id}
        return {"action": "error", "lease": lease_id, "status": status}

    def should_retry(self, lease_id: str, now: float) -> bool:
        return not (lease_id in self.evicted and now < self.open_until.get(lease_id, 0))

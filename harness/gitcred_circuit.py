#!/usr/bin/env python3
"""Dead-lease WS404 circuit breaker (blue: single predicate + result builder).
Threshold consecutive 404s -> circuit open, evict lease, cooldown suppresses retries.
Only 2xx resets; non-404 errors neither reset nor evict.
"""
from dataclasses import dataclass, field


@dataclass
class LeaseCircuit:
    threshold: int = 3
    cooldown_s: float = 600.0
    consecutive_404: dict = field(default_factory=dict)
    open_until: dict = field(default_factory=dict)
    retry_count: dict = field(default_factory=dict)

    def _suppressed(self, lease_id, now):
        return now < self.open_until.get(lease_id, 0)

    @staticmethod
    def _out(action, lease_id, **kw):
        return {"action": action, "lease": lease_id, **kw}

    def should_retry(self, lease_id: str, now: float) -> bool:
        return not self._suppressed(lease_id, now)

    def record(self, lease_id: str, status: int, now: float) -> dict:
        if self._suppressed(lease_id, now):
            return self._out("suppressed", lease_id, retry_growth=0)
        if status == 404:
            n = self.consecutive_404[lease_id] = self.consecutive_404.get(lease_id, 0) + 1
            self.retry_count[lease_id] = self.retry_count.get(lease_id, 0) + 1
            if n >= self.threshold:
                until = self.open_until[lease_id] = now + self.cooldown_s
                return self._out("circuit_open", lease_id, evicted=True, cooldown_until=until)
            return self._out("retry", lease_id, consecutive_404=n)
        if isinstance(status, int) and 200 <= status < 300:
            self.consecutive_404.pop(lease_id, None)
            return self._out("ok", lease_id)
        return self._out("error", lease_id, status=status)

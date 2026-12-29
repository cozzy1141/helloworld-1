#!/usr/bin/env python3
"""Caller wiring: gitcred fetch through LeaseCircuit (blue: single record path).
Transport injected; cooldown suppresses without touching transport;
eviction callback fires once on circuit_open; transport error = status 0.
"""
from gitcred_circuit import LeaseCircuit


class GitcredCaller:
    def __init__(self, transport, threshold=3, cooldown_s=600.0, on_evict=None):
        self.transport = transport
        self.circuit = LeaseCircuit(threshold=threshold, cooldown_s=cooldown_s)
        self.on_evict = on_evict

    def fetch(self, lease_id: str, now: float) -> dict:
        if not self.circuit.should_retry(lease_id, now):
            return {"action": "suppressed", "lease": lease_id, "retry_growth": 0}
        error = None
        try:
            status = self.transport(lease_id)
        except Exception as e:  # no reset, no evict
            status, error = 0, type(e).__name__
        r = self.circuit.record(lease_id, status, now)
        if error:
            r["error"] = error
        elif r["action"] == "circuit_open" and self.on_evict:
            self.on_evict(lease_id)
        return r

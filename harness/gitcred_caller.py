#!/usr/bin/env python3
"""Caller wiring stub: gitcred fetch through LeaseCircuit (green step).
Transport is injected (real WS/HTTP caller in colab-lab); cooldown suppresses
without touching transport; eviction callback fires once on circuit_open.
Config: threshold/cooldown_s constructor-injected (env wiring at deploy site).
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
        try:
            status = self.transport(lease_id)
        except Exception as e:  # transport error: no reset, no evict
            r = self.circuit.record(lease_id, 0, now)
            r["error"] = type(e).__name__
            return r
        r = self.circuit.record(lease_id, status, now)
        if r["action"] == "circuit_open" and self.on_evict:
            self.on_evict(lease_id)
        return r

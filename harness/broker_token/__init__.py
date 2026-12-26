"""Broker-scoped registry/git tokens for ephemeral sessions.

PAT stays at the broker; sessions receive only exact-package,
short-lived Bearer tokens (crane registrytoken) and repo-scoped
short-lived git credentials.
"""
from .client import BrokerClient, BrokerError
from .core import (GitCredential, ScopeError, ScopedToken, build_scope,
                   parse_scope)

__all__ = ["BrokerClient", "BrokerError", "GitCredential",
           "ScopeError", "ScopedToken", "build_scope", "parse_scope"]

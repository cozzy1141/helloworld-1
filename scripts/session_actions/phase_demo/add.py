"""Minimal addition helper for the phase_demo demo."""

from __future__ import annotations

from typing import Union

Number = Union[int, float]


def add(a: Number, b: Number) -> Number:
    """Return the sum of two numbers.

    Args:
        a: Left operand.
        b: Right operand.

    Returns:
        The numeric sum ``a + b``.
    """

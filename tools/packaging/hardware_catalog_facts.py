"""Numeric and textual facts in the pinned hardware catalog."""

import math
from dataclasses import dataclass


@dataclass(frozen=True)
class Value:
    number: float | None
    number_max: float | None
    unit: str | None
    text: str | None
    conditions: str | None

    def mm(self) -> float | None:
        if self.number is None or self.number_max is not None or self.conditions or not math.isfinite(self.number):
            return None
        if self.unit == "mm":
            return self.number
        return self.number / 1000 if self.unit == "um" else None


Facts = dict[str, dict[int, Value]]


def text(facts: Facts, field: str, item: int = 0) -> str | None:
    value = facts.get(field, {}).get(item)
    return value.text if value and not value.conditions else None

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

    def point(self) -> float | None:
        if self.number is None or self.number_max is not None or self.conditions or not math.isfinite(self.number):
            return None
        return self.number

    def mm(self) -> float | None:
        value = self.point()
        if value is None:
            return None
        if self.unit == "mm":
            return value
        return value / 1000 if self.unit == "um" else None


Facts = dict[str, dict[int, Value]]


def text(facts: Facts, field: str, item: int = 0) -> str | None:
    value = facts.get(field, {}).get(item)
    return value.text if value and not value.conditions else None

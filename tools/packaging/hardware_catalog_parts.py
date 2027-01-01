"""Project parts and factory fittings from the same release used by Slicer."""

import json
import math
import re
import sqlite3
from collections import defaultdict
from typing import TypedDict
from urllib.parse import urlsplit

from tools.packaging.hardware_catalog_facts import Facts, Value, text
from tools.process import ToolError


class PlateDimensions(TypedDict):
    widthMm: float | None
    depthMm: float | None


class Size(TypedDict):
    variant: str | None
    name: str | None
    nozzleDiameterMm: float | None
    material: str | None
    flow: str | None
    plateFormat: str | None
    plateDimensions: PlateDimensions | None


class Fit(TypedDict):
    printerId: str
    variant: str | None
    level: str
    condition: str | None
    printerVariants: list[str]
    positions: list[int]
    maxUnits: int | None


class Limit(TypedDict):
    name: str
    variant: str | None
    value: float | None
    maximum: float | None
    unit: str | None
    description: str | None
    condition: str | None


class StoreLink(TypedDict):
    storeId: str | None
    url: str
    variant: str | None
    region: str | None
    storeVariant: str | None


class Part(TypedDict):
    id: str
    name: str
    kind: str
    brandId: str
    brand: str | None
    sizes: list[Size]
    fit: list[Fit]
    limits: list[Limit]
    stores: list[StoreLink]


class Fitting(TypedDict):
    partId: str
    position: str
    nozzleDiameterMm: float | None
    material: str | None
    flow: str | None
    condition: str | None


class FactoryParts(TypedDict):
    printerId: str
    variant: str | None
    fittings: list[Fitting]


def part_facts(db: sqlite3.Connection) -> dict[str, dict[str, Facts]]:
    result: dict[str, dict[str, Facts]] = {}
    for part, variant, field, item, *value in db.execute("""
        SELECT v.hardware_id, v.variant, v.field, v.item, v.number, v.number_max,
               v.unit, v.text, v.conditions
        FROM hardware_values v JOIN hardware h ON h.id = v.hardware_id
        WHERE h.kind <> 'printer'
          AND (v.variant <> '' OR v.field IN ('format', 'name')
            OR v.field GLOB 'variants.*' OR v.field GLOB 'nozzles.*'
            OR v.field GLOB 'limits.*' OR v.field GLOB 'fit.*' OR v.field GLOB 'links.*')
        ORDER BY v.hardware_id, v.variant, v.field, v.item
    """):
        result.setdefault(part, {}).setdefault(variant, {}).setdefault(field, {})[item] = Value(*value)
    return result


def term_mm(measurement: object) -> float | None:
    if not isinstance(measurement, dict):
        return None
    value, unit = measurement.get("value"), measurement.get("unit")
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        return None
    return Value(float(value), None, unit if isinstance(unit, str) else None, None, None).mm()


def plate_dimensions(db: sqlite3.Connection) -> dict[str, PlateDimensions]:
    formats: dict[str, PlateDimensions] = {}
    for format_id, raw in db.execute("SELECT id, term FROM hardware_terms WHERE vocabulary = 'plate-formats'"):
        term = json.loads(raw)
        width, depth = term_mm(term.get("width")), term_mm(term.get("depth"))
        if width is not None or depth is not None:
            formats[format_id] = PlateDimensions(widthMm=width, depthMm=depth)
    return formats


def sizes(variants: dict[str, Facts], dimensions: dict[str, PlateDimensions]) -> list[Size]:
    result: list[Size] = []
    for variant, facts in variants.items():
        name, plate_format = text(facts, "name") if variant else None, text(facts, "format")
        initial_count = len(result)
        for group in ("variants", "nozzles"):
            for item, value in facts.get(f"{group}.diameter", {}).items():
                diameter = value.mm()
                if diameter is not None and diameter > 0:
                    result.append(
                        Size(
                            variant=variant or None,
                            name=name,
                            nozzleDiameterMm=diameter,
                            material=text(facts, f"{group}.material", item),
                            flow=text(facts, f"{group}.flow", item),
                            plateFormat=plate_format,
                            plateDimensions=dimensions.get(plate_format) if plate_format else None,
                        )
                    )
        if len(result) == initial_count and (variant or plate_format):
            result.append(
                Size(
                    variant=variant or None,
                    name=name,
                    nozzleDiameterMm=None,
                    material=None,
                    flow=None,
                    plateFormat=plate_format,
                    plateDimensions=dimensions.get(plate_format) if plate_format else None,
                )
            )
    return result


def fit_scope(facts: Facts, field: str) -> list[str]:
    variants = []
    for value in facts.get(field, {}).values():
        if value.text is None or value.conditions is not None:
            raise ToolError(f"Unrecognized hardware fit scope: {field}")
        variants.append(value.text)
    return variants


def fit_count(value: Value) -> int:
    number = value.number
    if (
        number is None
        or not math.isfinite(number)
        or number <= 0
        or number % 1
        or value.conditions is not None
        or value.number_max is not None
    ):
        raise ToolError("Expected a positive integer for a hardware fit position or unit limit")
    return int(number)


def fits(db: sqlite3.Connection, facts: dict[str, dict[str, Facts]]) -> dict[str, list[Fit]]:
    result: dict[str, list[Fit]] = defaultdict(list)
    for part, variant, printer, level, condition in db.execute("""
        SELECT hardware_id, variant, printer_id, level, condition
        FROM hardware_fit ORDER BY hardware_id, variant, printer_id
    """):
        scoped = facts.get(part, {}).get(variant, {})
        max_units = scoped.get(f"fit.{printer}.max_units", {}).get(0)
        result[part].append(
            Fit(
                printerId=printer,
                variant=variant or None,
                level=level,
                condition=condition,
                printerVariants=fit_scope(scoped, f"fit.{printer}.variants"),
                positions=[fit_count(value) for value in scoped.get(f"fit.{printer}.positions", {}).values()],
                maxUnits=fit_count(max_units) if max_units else None,
            )
        )
    return result


def finite(value: float | None) -> float | None:
    return value if value is not None and math.isfinite(value) else None


def limits(variants: dict[str, Facts]) -> list[Limit]:
    return [
        Limit(
            name=field.removeprefix("limits."),
            variant=variant or None,
            value=finite(value.number),
            maximum=finite(value.number_max),
            unit=value.unit,
            description=value.text,
            condition=value.conditions,
        )
        for variant, facts in variants.items()
        for field, values in facts.items()
        if field.startswith("limits.")
        for value in values.values()
    ]


def stores(variants: dict[str, Facts]) -> list[StoreLink]:
    result: list[StoreLink] = []
    for variant, facts in variants.items():
        for item in facts.get("links.url", {}):
            url = text(facts, "links.url", item)
            if url:
                parsed = urlsplit(url)
                if parsed.scheme == "https" and parsed.hostname and parsed.username is None:
                    result.append(
                        StoreLink(
                            storeId=text(facts, "links.store", item),
                            url=url,
                            variant=variant or None,
                            region=text(facts, "links.region", item),
                            storeVariant=text(facts, "links.variant", item),
                        )
                    )
    return result


def project_parts(db: sqlite3.Connection) -> list[Part]:
    facts = part_facts(db)
    fit = fits(db, facts)
    dimensions = plate_dimensions(db)
    parts: list[Part] = []
    for part, kind, name, brand_id, brand in db.execute("""
        SELECT h.id, h.kind, h.name, h.brand_id, b.name
        FROM hardware h
        LEFT JOIN hardware_terms b ON b.vocabulary = 'brands' AND b.id = h.brand_id
        WHERE h.kind <> 'printer'
        ORDER BY h.id
    """):
        variants = facts.get(part, {})
        parts.append(
            Part(
                id=part,
                name=name,
                kind=kind,
                brandId=brand_id,
                brand=brand,
                sizes=sizes(variants, dimensions),
                fit=fit.get(part, []),
                limits=limits(variants),
                stores=stores(variants),
            )
        )
    return parts


_TOOL = re.compile(r"tools\.stock\.(\d+)\.(toolhead|extruder|hotend|nozzle)")


def position(field: str, item: int) -> str | None:
    if field == "stock_plate":
        return "bed"
    if field == "material_systems.stock":
        return f"material-system.{item + 1}"
    if tool := _TOOL.fullmatch(field):
        return f"tool.{tool[1]}.{tool[2]}"
    return None


def fittings(facts: Facts, known: set[str]) -> list[Fitting]:
    result: list[Fitting] = []
    for field, values in facts.items():
        for item, value in values.items():
            slot, part = position(field, item), value.text
            if slot is None or part is None or part not in known:
                continue
            nozzle = field + "_variant" if field.endswith(".nozzle") else ""
            diameter = facts.get(f"{nozzle}.diameter", {}).get(item)
            result.append(
                Fitting(
                    partId=part,
                    position=slot,
                    condition=value.conditions,
                    nozzleDiameterMm=diameter.mm() if diameter else None,
                    material=text(facts, f"{nozzle}.material", item),
                    flow=text(facts, f"{nozzle}.flow", item),
                )
            )
    return result


def factory_parts(db: sqlite3.Connection) -> list[FactoryParts]:
    known = {part for (part,) in db.execute("SELECT id FROM hardware WHERE kind <> 'printer'")}
    facts: dict[tuple[str, str], Facts] = {}
    for printer, variant, field, item, *value in db.execute("""
        SELECT v.hardware_id, v.variant, v.field, v.item, v.number, v.number_max,
               v.unit, v.text, v.conditions
        FROM hardware_values v JOIN hardware h ON h.id = v.hardware_id AND h.kind = 'printer'
        WHERE v.field IN ('stock_plate', 'material_systems.stock') OR v.field GLOB 'tools.stock.*'
        ORDER BY v.hardware_id, v.variant, v.field, v.item
    """):
        facts.setdefault((printer, variant), {}).setdefault(field, {})[item] = Value(*value)
    return [
        FactoryParts(printerId=printer, variant=variant or None, fittings=stock)
        for (printer, variant), values in facts.items()
        if (stock := fittings(values, known))
    ]

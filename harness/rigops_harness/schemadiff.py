"""Finds changes to a JSON Schema that would break existing documents or readers."""

from __future__ import annotations

import json
from typing import Any

# Keywords whose value is itself a schema, a list of schemas, or a map of them.
ONE = ("items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames")
MANY = ("anyOf", "oneOf", "allOf", "prefixItems")
NAMED = ("properties", "$defs", "definitions", "patternProperties")
LOWER_BOUNDS = ("minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties")
UPPER_BOUNDS = ("maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties")
ANNOTATIONS = {"title", "description", "examples", "default", "$comment", "$id", "$schema"}
HANDLED = {
    *ONE, *MANY, *NAMED, *LOWER_BOUNDS, *UPPER_BOUNDS, *ANNOTATIONS, "type", "enum", "required",
}  # fmt: skip


def breaking_changes(old_text: str, new_text: str) -> list[str]:
    try:
        new = json.loads(new_text)
    except json.JSONDecodeError as error:
        return [f"not valid JSON: {error}"]
    out: list[str] = []
    _compare(json.loads(old_text), new, "$", out)
    return out


def _types(schema: dict[str, Any]) -> set[str] | None:
    value = schema.get("type")
    if value is None:
        return None
    types = {value} if isinstance(value, str) else set(value)
    return types | {"integer"} if "number" in types else types


def _compare(old: Any, new: Any, at: str, out: list[str]) -> None:
    if old == new:
        return
    if isinstance(old, bool) or isinstance(new, bool):
        if new is not True and new != {}:
            out.append(f"{at}: now more restrictive")
        return
    if not isinstance(old, dict) or not isinstance(new, dict):
        out.append(f"{at}: changed shape")
        return

    before, after = _types(old), _types(new)
    if after is not None and (before is None or not before <= after):
        out.append(f"{at}: type narrowed or changed")
    if "enum" in new:
        kept = new["enum"]
        if "enum" not in old or any(v not in kept for v in old["enum"]):
            out.append(f"{at}: enum values removed")
    for name in sorted(set(new.get("required", [])) - set(old.get("required", []))):
        out.append(f"{at}.{name}: became required")
    for key in LOWER_BOUNDS:
        if key in new and (key not in old or new[key] > old[key]):
            out.append(f"{at}: {key} tightened")
    for key in UPPER_BOUNDS:
        if key in new and (key not in old or new[key] < old[key]):
            out.append(f"{at}: {key} tightened")

    for key in NAMED:
        a, b = old.get(key, {}), new.get(key, {})
        for name in a:
            if name not in b:
                out.append(f"{at}.{name}: removed")
            else:
                _compare(a[name], b[name], f"{at}.{name}", out)
    for key in ONE:
        if key in new:
            _compare(old.get(key, True), new[key], f"{at}.{key}", out)
    for key in MANY:
        a, b = old.get(key), new.get(key)
        if b is None:
            continue
        if a is None or len(a) != len(b):
            out.append(f"{at}.{key}: alternatives changed")
            continue
        for i, (x, y) in enumerate(zip(a, b, strict=True)):
            _compare(x, y, f"{at}.{key}[{i}]", out)
    # Anything this module does not understand counts as breaking.
    for key in sorted((old.keys() | new.keys()) - HANDLED):
        if key in new and old.get(key) != new[key]:
            out.append(f"{at}: {key} changed")

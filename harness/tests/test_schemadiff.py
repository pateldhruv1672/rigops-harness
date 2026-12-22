from __future__ import annotations

import json
from typing import Any

import pytest

from rigops_harness.schemadiff import breaking_changes

BASE: dict[str, Any] = {
    "type": "object",
    "required": ["gain"],
    "properties": {
        "gain": {"type": "number", "maximum": 10},
        "unit": {"enum": ["N", "V"]},
        "tags": {"type": "array", "items": {"type": "string"}},
    },
}


def diff(**properties: Any) -> list[str]:
    new = json.loads(json.dumps(BASE))
    new["properties"].update(properties)
    return breaking_changes(json.dumps(BASE), json.dumps(new))


@pytest.mark.parametrize(
    "change",
    [
        {"gain": {"type": "number", "maximum": 20}},
        {"gain": {"type": ["number", "null"], "maximum": 10}},
        {"gain": {"type": "number", "maximum": 10, "description": "scale"}},
        {"unit": {"enum": ["N", "V", "A"]}},
        {"extra": {"type": "string"}},
        {"tags": {"type": "array"}},
    ],
)
def test_compatible(change: dict[str, Any]) -> None:
    assert diff(**change) == []


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ({"gain": {"type": "integer", "maximum": 10}}, "type narrowed"),
        ({"gain": {"type": "string"}}, "type narrowed"),
        ({"gain": {"type": "number", "maximum": 5}}, "maximum tightened"),
        ({"gain": {"type": "number", "maximum": 10, "multipleOf": 2}}, "multipleOf changed"),
        ({"unit": {"enum": ["N"]}}, "enum values removed"),
        ({"tags": {"type": "array", "items": {"type": "integer"}}}, "items: type"),
        ({"tags": False}, "more restrictive"),
    ],
)
def test_breaking(change: dict[str, Any], reason: str) -> None:
    assert reason in "\n".join(diff(**change))


def test_removed_and_required() -> None:
    old = json.dumps(BASE)
    fewer = {**BASE, "properties": {"gain": BASE["properties"]["gain"]}}
    assert breaking_changes(old, json.dumps(fewer)) == ["$.unit: removed", "$.tags: removed"]
    stricter = {**BASE, "required": ["gain", "unit"]}
    assert breaking_changes(old, json.dumps(stricter)) == ["$.unit: became required"]
    assert "not valid JSON" in breaking_changes(old, "{")[0]

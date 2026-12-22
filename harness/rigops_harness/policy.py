"""The gate policy, `rigops.toml`, always read from the base commit."""

from __future__ import annotations

import tomllib
from dataclasses import dataclass
from fnmatch import fnmatchcase

POLICY_FILE = "rigops.toml"
# An agent may never edit what judges it, whatever the policy allows.
ALWAYS_PROTECTED = (POLICY_FILE, ".github/*", ".git*")


class PolicyError(ValueError):
    pass


@dataclass(frozen=True)
class TestScope:
    __test__ = False  # not a pytest class

    paths: tuple[str, ...]
    run: tuple[str, ...]


@dataclass(frozen=True)
class Policy:
    allowed: tuple[str, ...]
    protected: tuple[str, ...]
    max_files: int
    max_lines: int
    tests: tuple[TestScope, ...]
    lint: tuple[str, ...]
    types: tuple[str, ...]
    schemas: tuple[str, ...]
    timeout_s: int

    def may_edit(self, path: str) -> bool:
        if matches(path, ALWAYS_PROTECTED) or matches(path, self.protected):
            return False
        return matches(path, self.allowed)


def matches(path: str, patterns: tuple[str, ...]) -> bool:
    """Glob match in which `*` also crosses `/`."""
    return any(fnmatchcase(path, pattern) for pattern in patterns)


def _strings(value: object, where: str, *, required: bool = True) -> tuple[str, ...]:
    if value is None and not required:
        return ()
    if not isinstance(value, list) or not all(isinstance(v, str) and v for v in value):
        raise PolicyError(f"{where}: expected a list of strings")
    if required and not value:
        raise PolicyError(f"{where}: must not be empty")
    return tuple(value)


def _positive(value: object, where: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 1:
        raise PolicyError(f"{where}: expected a positive integer")
    return value


def parse_policy(text: str) -> Policy:
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError as error:
        raise PolicyError(f"{POLICY_FILE}: {error}") from error
    unknown = data.keys() - {"scope", "gates", "tests"}
    if unknown:
        raise PolicyError(f"{POLICY_FILE}: unknown section {sorted(unknown)[0]}")
    scope, gates, tests = data.get("scope", {}), data.get("gates", {}), data.get("tests", [])
    if not tests:
        raise PolicyError("tests: at least one [[tests]] entry is required")
    return Policy(
        allowed=_strings(scope.get("allowed"), "scope.allowed"),
        protected=_strings(scope.get("protected"), "scope.protected", required=False),
        max_files=_positive(scope.get("max_files", 20), "scope.max_files"),
        max_lines=_positive(scope.get("max_lines", 500), "scope.max_lines"),
        tests=tuple(
            TestScope(_strings(t.get("paths"), "tests.paths"), _strings(t.get("run"), "tests.run"))
            for t in tests
        ),
        lint=_strings(gates.get("lint"), "gates.lint"),
        types=_strings(gates.get("types"), "gates.types"),
        schemas=_strings(gates.get("schemas"), "gates.schemas", required=False),
        timeout_s=_positive(gates.get("timeout_s", 600), "gates.timeout_s"),
    )

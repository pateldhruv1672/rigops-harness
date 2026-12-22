"""The five gates every agent change must pass."""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import PurePosixPath

from .policy import Policy, matches
from .repo import Change, Repo, run
from .schemadiff import breaking_changes

DETAIL_LIMIT = 3500


@dataclass(frozen=True)
class Gate:
    name: str
    passed: bool
    detail: str
    duration_ms: int


def run_gates(repo: Repo, base: str, tree: str, policy: Policy) -> list[Gate]:
    changes = repo.changes(base, tree)
    gates = [
        _timed("scope", lambda: check_scope(changes, policy)),
        _timed("schema", lambda: check_schemas(repo, base, tree, changes, policy)),
    ]
    if not all(g.passed for g in gates):
        # Out-of-scope edits could rewire the tools below, so nothing is run.
        skipped = "not run: the change was rejected before any command was started"
        return [*gates, *(Gate(name, False, skipped, 0) for name in ("tests", "lint", "types"))]

    def command(args: tuple[str, ...]) -> Callable[[], tuple[bool, str]]:
        def check() -> tuple[bool, str]:
            result = run(args, repo.path, policy.timeout_s)
            return result.code == 0, result.output.strip()

        return check

    gates.append(_timed("tests", lambda: check_tests(repo, changes, policy)))
    gates.append(_timed("lint", command(policy.lint)))
    gates.append(_timed("types", command(policy.types)))
    if repo.snapshot() != tree:
        # What was checked must be exactly what gets committed.
        changed = "running the gates modified the working copy"
        return [Gate(g.name, False, changed, g.duration_ms) for g in gates]
    return gates


def _timed(name: str, check: Callable[[], tuple[bool, str]]) -> Gate:
    start = time.monotonic()
    passed, detail = check()
    # The end of a log holds the failure summary.
    return Gate(name, passed, detail[-DETAIL_LIMIT:], int((time.monotonic() - start) * 1000))


def check_scope(changes: list[Change], policy: Policy) -> tuple[bool, str]:
    if not changes:
        return False, "the agent made no change"
    problems = []
    for change in changes:
        if not policy.may_edit(change.path):
            problems.append(f"{change.path}: outside the allowed paths")
        elif change.mode in ("120000", "160000"):
            problems.append(f"{change.path}: symlinks and submodules are not allowed")
    if len(changes) > policy.max_files:
        problems.append(f"{len(changes)} files changed, limit is {policy.max_files}")
    total = sum(c.lines for c in changes)
    if total > policy.max_lines:
        size = "a binary file was changed" if total >= 10**9 else f"{total} lines changed"
        problems.append(f"{size}, limit is {policy.max_lines} lines")
    return not problems, "\n".join(problems) or f"{len(changes)} files, {total} lines"


def check_schemas(
    repo: Repo, base: str, tree: str, changes: list[Change], policy: Policy
) -> tuple[bool, str]:
    problems = []
    checked = 0
    for change in changes:
        if not matches(change.path, policy.schemas) or change.status == "A":
            continue
        checked += 1
        old, new = repo.show(base, change.path), repo.show(tree, change.path)
        if new is None or old is None:
            problems.append(f"{change.path}: schema was removed")
        else:
            problems += [f"{change.path} {p}" for p in breaking_changes(old, new)]
    return not problems, "\n".join(problems) or f"{checked} schemas changed, none breaking"


def check_tests(repo: Repo, changes: list[Change], policy: Policy) -> tuple[bool, str]:
    """Run each test command whose paths were touched; untested code is a failure."""
    untested = [
        c.path
        for c in changes
        if PurePosixPath(c.path).suffix not in (".md", ".txt")
        and not any(matches(c.path, t.paths) for t in policy.tests)
    ]
    if untested:
        return False, "no test command covers: " + ", ".join(untested)
    output = []
    for scope in policy.tests:
        if not any(matches(c.path, scope.paths) for c in changes):
            continue
        result = run(scope.run, repo.path, policy.timeout_s)
        output.append(f"$ {' '.join(scope.run)}\n{result.output.strip()}")
        if result.code != 0:
            return False, "\n".join(output)
    return True, "\n".join(output) or "documentation only"

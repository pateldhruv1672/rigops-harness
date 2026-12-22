"""Runs an agent command, gates its change, and only then lets it out."""

from __future__ import annotations

import subprocess
import uuid
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .gates import Gate, run_gates
from .policy import POLICY_FILE, PolicyError, parse_policy
from .repo import Repo, clean_env, run

Log = Callable[[str], None]


@dataclass(frozen=True)
class Task:
    repo: str  # owner/name on GitHub
    number: int
    title: str
    instructions: str


@dataclass(frozen=True)
class Outcome:
    run_id: str
    base_sha: str
    head_sha: str
    tree_sha: str
    gates: list[Gate]

    @property
    def passed(self) -> bool:
        return all(g.passed for g in self.gates)

    def evidence(self, task: Task) -> dict[str, Any]:
        return {
            "id": self.run_id,
            "repo": task.repo,
            "number": task.number,
            "base_sha": self.base_sha,
            "head_sha": self.head_sha,
            "tree_sha": self.tree_sha,
            "finished_at": datetime.now(UTC).isoformat(timespec="milliseconds"),
            "gates": [asdict(g) for g in self.gates],
        }


def attempt(
    repo: Repo,
    task: Task,
    base_ref: str,
    agent: Sequence[str],
    max_attempts: int,
    agent_timeout_s: int,
    pass_env: Sequence[str],
    log: Log,
) -> Outcome:
    """Let the agent try up to `max_attempts` times, feeding back gate failures."""
    base = repo.resolve(base_ref)
    text = repo.show(base, POLICY_FILE)
    if text is None:
        raise PolicyError(f"{POLICY_FILE} is missing from {base_ref}")
    policy = parse_policy(text)
    prompt = task.instructions
    with repo.worktree(base) as work:
        for number in range(1, max_attempts + 1):
            log(f"attempt {number} of {max_attempts}")
            result = run(agent, work.path, agent_timeout_s, prompt, clean_env(pass_env))
            if result.code != 0:
                log(f"agent exited with status {result.code}: {result.output.strip()[-500:]}")
            tree = work.snapshot()
            work.drop_ignored()
            gates = run_gates(work, base, tree, policy)
            for gate in gates:
                log(f"  {'pass' if gate.passed else 'FAIL'} {gate.name}")
            head = work.commit_tree(tree, base, f"{task.title}\n\nRefs #{task.number}")
            outcome = Outcome(str(uuid.uuid4()), base, head, tree, gates)
            if outcome.passed:
                break
            failures = "\n\n".join(f"{g.name}:\n{g.detail}" for g in gates if not g.passed)
            prompt = f"{task.instructions}\n\nYour last change failed these checks:\n\n{failures}\n"
    return outcome


def open_draft(repo: Repo, task: Task, outcome: Outcome, base_branch: str) -> str:
    """Push the gated commit and open a draft pull request with the GitHub CLI."""
    if not outcome.passed:
        raise RuntimeError("refusing to publish a change that failed its gates")
    branch = f"agent/{task.number}-{outcome.run_id[:8]}"
    repo.git("push", "origin", f"{outcome.head_sha}:refs/heads/{branch}")
    checks = "\n".join(f"- {g.name}: passed" for g in outcome.gates)
    body = (
        f"Refs #{task.number}\n\nWritten by a coding agent. Gates run by the harness:\n\n{checks}\n"
    )
    command = ["gh", "pr", "create", "--draft", "--repo", task.repo, "--base", base_branch]
    command += ["--head", branch, "--title", task.title, "--body", body]
    done = subprocess.run(
        command,
        cwd=repo.path,
        capture_output=True,
        text=True,
        check=False,
    )
    if done.returncode != 0:
        raise RuntimeError(f"gh pr create: {done.stderr.strip()}")
    return done.stdout.strip().splitlines()[-1]


def load_instructions(path: Path) -> str:
    text = path.read_text()
    if not text.strip():
        raise ValueError(f"{path} is empty")
    return text

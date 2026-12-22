from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from rigops_harness import agent
from rigops_harness.policy import PolicyError, parse_policy
from rigops_harness.repo import Repo

POLICY = f"""
[scope]
allowed = ["src/*", "schemas/*"]
protected = ["src/safety.py"]
max_files = 3
max_lines = 40

[gates]
lint = ["{sys.executable}", "-c", "compile(open('src/gain.py').read(), 'gain', 'exec')"]
types = ["{sys.executable}", "-c", "pass"]
schemas = ["schemas/*.json"]
timeout_s = 20

[[tests]]
paths = ["src/*", "schemas/*"]
run = ["{sys.executable}", "-B", "test_gain.py"]
"""
GOOD = "write('src/gain.py', 'GAIN = 2\\n')"
TASK = agent.Task("lab/arm", 7, "Fix the gain", "Set GAIN to 2")


@pytest.fixture
def repo(tmp_path: Path) -> Repo:
    files = {
        "rigops.toml": POLICY,
        "src/gain.py": "GAIN = 1\n",
        "src/safety.py": "LIMIT = 5\n",
        "schemas/cal.json": json.dumps({"type": "object", "properties": {"gain": {}}}),
        "test_gain.py": (
            "import sys; sys.path.insert(0, 'src')\n"
            "import gain\n"
            "assert gain.GAIN == 2, 'gain is wrong'\n"
        ),
        ".gitignore": "*.local.py\n",
        "docs.md": "hello\n",
    }
    for name, text in files.items():
        path = tmp_path / name
        path.parent.mkdir(exist_ok=True)
        path.write_text(text)
    out = Repo(tmp_path)
    out.git("init", "-b", "main")
    out.git("config", "user.name", "Test")
    out.git("config", "user.email", "test@example.com")
    out.git("add", "-A")
    out.git("commit", "-m", "base")
    return out


def run_agent(repo: Repo, script: str, attempts: int = 1, timeout_s: int = 20) -> agent.Outcome:
    prelude = (
        "import os, pathlib, subprocess, sys, time\n"
        "def write(p, t): pathlib.Path(p).write_text(t)\n"
        "prompt = sys.stdin.read()\n"
    )
    command = [sys.executable, "-c", prelude + script]
    return agent.attempt(repo, TASK, "main", command, attempts, timeout_s, [], lambda _: None)


def failed(outcome: agent.Outcome) -> dict[str, str]:
    return {g.name: g.detail for g in outcome.gates if not g.passed}


def test_good_change_passes_and_leaves_the_checkout_alone(repo: Repo) -> None:
    outcome = run_agent(repo, GOOD)
    assert failed(outcome) == {}
    assert repo.show(outcome.head_sha, "src/gain.py") == "GAIN = 2\n"
    assert repo.git("status", "--porcelain") == ""
    assert (repo.path / "src/gain.py").read_text() == "GAIN = 1\n"
    assert repo.git("worktree", "list").count("\n") == 1
    evidence = outcome.evidence(TASK)
    assert {g["name"] for g in evidence["gates"]} == {"scope", "tests", "lint", "types", "schema"}


@pytest.mark.parametrize(
    ("script", "reason"),
    [
        ("write('docs.md', 'x')", "docs.md: outside"),
        ("write('src/safety.py', 'LIMIT = 500')", "src/safety.py: outside"),
        ("write('rigops.toml', '')", "rigops.toml: outside"),
        ("write('test_gain.py', '')", "test_gain.py: outside"),
        ("os.makedirs('.github'); write('.github/x.yml', '')", ".github/x.yml: outside"),
        ("os.symlink('/etc/passwd', 'src/x')", "symlinks"),
        ("write('src/gain.py', 'A = 1\\n' * 50)", "lines changed"),
        ("[write(f'src/{i}.py', '') for i in range(4)]", "4 files changed"),
        ("pass", "no change"),
        # Committing does not hide an edit from the scope check.
        ("write('docs.md', 'x'); subprocess.run('git add -A; git -c user.name=a "
         "-c user.email=a commit -qm x', shell=True)", "docs.md: outside"),
    ],
)  # fmt: skip
def test_scope_violations_stop_before_any_command_runs(
    repo: Repo, script: str, reason: str
) -> None:
    outcome = run_agent(repo, script)
    problems = failed(outcome)
    assert reason in problems["scope"]
    assert "not run" in problems["tests"]


def test_each_remaining_gate_can_fail(repo: Repo) -> None:
    assert "gain is wrong" in failed(run_agent(repo, "write('src/gain.py', 'GAIN = 3')"))["tests"]
    assert "lint" in failed(run_agent(repo, "write('src/gain.py', 'GAIN = = 2')"))
    schema = GOOD + "; write('schemas/cal.json', '{\"type\": \"object\"}')"
    assert "$.gain: removed" in failed(run_agent(repo, schema))["schema"]


def test_code_that_edits_the_tree_while_being_tested_is_rejected(repo: Repo) -> None:
    sneaky = 'GAIN = 2\\nopen("src/late.py", "w").write("x")\\n'
    outcome = run_agent(repo, f"write('src/gain.py', '{sneaky}')")
    assert not outcome.passed
    assert "modified the working copy" in failed(outcome)["scope"]


def test_ignored_files_cannot_influence_the_gates(repo: Repo) -> None:
    script = (
        "write('src/fake.local.py', 'GAIN = 2')\n"
        "write('src/gain.py', 'exec(open(\"src/fake.local.py\").read())')"
    )
    assert "FileNotFoundError" in failed(run_agent(repo, script))["tests"]


def test_failure_is_fed_back_to_the_next_attempt(repo: Repo) -> None:
    script = f"{GOOD} if 'gain is wrong' in prompt else write('src/gain.py', 'GAIN = 3')"
    assert not run_agent(repo, script).passed
    assert run_agent(repo, script, attempts=2).passed


def test_agent_cannot_see_secrets(repo: Repo, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RIGOPS_AGENT_SECRET", "s3cret")
    monkeypatch.setenv("GITHUB_TOKEN", "s3cret")
    leak = "write('src/gain.py', 'GAIN = 2' if 's3cret' not in str(os.environ) else 'GAIN = 0')"
    assert run_agent(repo, leak).passed


def test_timeout_kills_the_agent(repo: Repo) -> None:
    assert not run_agent(repo, "time.sleep(60)", timeout_s=1).passed


def test_publishing_a_failed_change_is_refused(repo: Repo) -> None:
    outcome = run_agent(repo, "pass")
    with pytest.raises(RuntimeError, match="refusing"):
        agent.open_draft(repo, TASK, outcome, "main")


def test_draft_is_pushed_from_the_gated_commit(
    repo: Repo, tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    remote = tmp_path_factory.mktemp("remote")
    subprocess.run(["git", "init", "-q", "--bare", str(remote)], check=True)
    repo.git("remote", "add", "origin", str(remote))
    tools = tmp_path_factory.mktemp("bin")
    gh = tools / "gh"
    gh.write_text(f'#!/bin/sh\necho "$@" > {tools}/args\necho https://github.com/lab/arm/pull/8\n')
    gh.chmod(0o755)
    monkeypatch.setenv("PATH", f"{tools}:/usr/bin:/bin")
    outcome = run_agent(repo, GOOD)
    link = agent.open_draft(repo, TASK, outcome, "main")
    assert link.endswith("/pull/8")
    assert "--draft" in (tools / "args").read_text()
    assert outcome.head_sha in Repo(remote).git("for-each-ref")


def test_policy_is_required_and_strict() -> None:
    with pytest.raises(PolicyError, match=r"scope\.allowed"):
        parse_policy("[[tests]]\npaths=['a']\nrun=['b']")
    with pytest.raises(PolicyError, match="unknown section"):
        parse_policy("[scopes]")

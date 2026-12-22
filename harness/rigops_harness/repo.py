"""Git plumbing for an isolated agent worktree."""

from __future__ import annotations

import os
import signal
import subprocess
import tempfile
from collections.abc import Iterator, Sequence
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path

# Agents and the code they write never see tokens or signing secrets.
SAFE_ENV = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "USER", "LOGNAME", "SHELL", "TERM")


@dataclass(frozen=True)
class Result:
    code: int
    output: str
    timed_out: bool = False


def clean_env(extra: Sequence[str] = ()) -> dict[str, str]:
    return {k: os.environ[k] for k in (*SAFE_ENV, *extra) if k in os.environ}


def run(
    command: Sequence[str],
    cwd: Path,
    timeout_s: int,
    stdin: str = "",
    env: dict[str, str] | None = None,
) -> Result:
    """Run a command in its own process group, killing the group on timeout."""
    try:
        process = subprocess.Popen(
            command,
            cwd=cwd,
            env=clean_env() if env is None else env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
            start_new_session=True,
        )
    except OSError as error:
        return Result(127, f"cannot run {command[0]}: {error.strerror}")
    try:
        output, _ = process.communicate(stdin, timeout=timeout_s)
        # Nothing the command started may keep editing the tree afterwards.
        with suppress(ProcessLookupError, PermissionError):
            os.killpg(process.pid, signal.SIGKILL)
        return Result(process.returncode, output)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        output, _ = process.communicate()
        return Result(-1, f"{output}\ntimed out after {timeout_s} s", timed_out=True)


@dataclass(frozen=True)
class Change:
    path: str
    status: str  # A, M, D or T
    mode: str
    lines: int


class Repo:
    def __init__(self, path: Path) -> None:
        self.path = path

    def git(self, *args: str) -> str:
        # Hooks and fsmonitor could run code that an agent wrote.
        safe = ("-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false")
        done = subprocess.run(
            ["git", *safe, *args], cwd=self.path, capture_output=True, text=True, check=False
        )
        if done.returncode != 0:
            raise RuntimeError(f"git {args[0]}: {done.stderr.strip()}")
        return done.stdout

    def resolve(self, ref: str) -> str:
        return self.git("rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}").strip()

    def show(self, commit: str, path: str) -> str | None:
        try:
            return self.git("show", f"{commit}:{path}")
        except RuntimeError:
            return None

    def snapshot(self) -> str:
        """Stage everything and return the tree id of the working copy."""
        self.git("add", "-A")
        return self.git("write-tree").strip()

    def drop_ignored(self) -> None:
        """Delete ignored files, which would affect the gates but never be committed."""
        self.git("clean", "-ffdXq")

    def changes(self, base: str, tree: str) -> list[Change]:
        raw = self.git("diff-tree", "-r", "-z", "--no-renames", base, tree).split("\0")
        lines: dict[str, int] = {}
        for entry in self.git(
            "diff-tree", "-r", "-z", "--no-renames", "--numstat", base, tree
        ).split("\0"):
            if entry:
                added, removed, path = entry.split("\t", 2)
                # Binary files report "-"; count them as over any line limit.
                lines[path] = 10**9 if added == "-" else int(added) + int(removed)
        out = []
        for meta, path in zip(raw[::2], raw[1::2], strict=False):
            _, mode, _, _, status = meta.lstrip(":").split(" ")
            out.append(Change(path, status[0], mode, lines.get(path, 0)))
        return out

    def commit_tree(self, tree: str, parent: str, message: str) -> str:
        """Commit exactly the gated tree, ignoring any commits the agent made."""
        return self.git("commit-tree", tree, "-p", parent, "-m", message).strip()

    @contextmanager
    def worktree(self, commit: str) -> Iterator[Repo]:
        with tempfile.TemporaryDirectory(prefix="rigops-") as folder:
            path = Path(folder).resolve() / "work"
            self.git("worktree", "add", "--detach", str(path), commit)
            try:
                yield Repo(path)
            finally:
                self.git("worktree", "remove", "--force", str(path))

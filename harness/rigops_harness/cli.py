"""Command line entry point."""

from __future__ import annotations

import argparse
import json
import os
import shlex
import sys
from collections.abc import Sequence
from pathlib import Path

from . import agent, tracker
from .repo import Repo

UPLOADS = {"upload-bench": "bench-runs", "upload-calibration": "calibrations"}


def _env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise ValueError(f"{name} is not set")
    return value


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="rigops",
        description="Upload bench artifacts and run coding agents behind gates.",
        epilog="Exit status: 0 success, 1 gates failed, 2 usage, input or tracker error.",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    for name in UPLOADS:
        up = commands.add_parser(name, help="Send JSON files to the tracker.")
        up.add_argument("files", type=Path, nargs="+")
    fix = commands.add_parser("agent", help="Run an agent on one issue and gate its change.")
    fix.add_argument("--repo", required=True, help="GitHub repository, owner/name")
    fix.add_argument("--issue", type=int, required=True)
    fix.add_argument("--title", required=True, help="commit and pull request title")
    fix.add_argument("--instructions", type=Path, required=True)
    fix.add_argument(
        "--agent", required=True, help="agent command line; it reads the instructions on stdin"
    )
    fix.add_argument("--checkout", type=Path, default=Path("."))
    fix.add_argument("--base", default="main")
    fix.add_argument("--attempts", type=int, default=3)
    fix.add_argument("--agent-timeout", type=int, default=1800, metavar="SECONDS")
    fix.add_argument(
        "--pass-env", action="append", default=[], metavar="NAME",
        help="environment variable the agent may see, such as its API key",
    )  # fmt: skip
    fix.add_argument(
        "--publish", action="store_true", help="report to the tracker and open a draft PR"
    )
    return parser


def _log(text: str) -> None:
    print(text, file=sys.stderr)


def _agent(args: argparse.Namespace) -> int:
    task = agent.Task(args.repo, args.issue, args.title, agent.load_instructions(args.instructions))
    if args.attempts < 1:
        raise ValueError("--attempts must be at least 1")
    # Fail on missing settings now rather than after a long agent run.
    url, secret = (_env("RIGOPS_URL"), _env("RIGOPS_AGENT_SECRET")) if args.publish else ("", "")
    repo = Repo(args.checkout.resolve())
    outcome = agent.attempt(
        repo, task, args.base, shlex.split(args.agent), args.attempts, args.agent_timeout,
        args.pass_env, _log,
    )  # fmt: skip
    evidence = outcome.evidence(task)
    print(json.dumps(evidence, indent=2))
    if args.publish:
        try:
            tracker.send_signed(url, secret, "/api/agent-runs", evidence)
        except tracker.TrackerError as error:
            if outcome.passed:
                raise
            _log(str(error))  # a rejection is expected for a failed run
        if outcome.passed:
            link = agent.open_draft(repo, task, outcome, args.base)
            document = {"id": outcome.run_id, "url": link}
            tracker.send_signed(url, secret, "/api/agent-runs/pull-request", document)
            _log(f"opened {link}")
    return 0 if outcome.passed else 1


def _upload(args: argparse.Namespace) -> int:
    url, token = _env("RIGOPS_URL"), _env("RIGOPS_UPLOAD_TOKEN")
    for path in args.files:
        created = tracker.upload(url, token, UPLOADS[args.command], json.loads(path.read_text()))
        _log(f"{path}: {'uploaded' if created else 'already uploaded'}")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        return _agent(args) if args.command == "agent" else _upload(args)
    except (OSError, RuntimeError, ValueError) as error:
        print(f"rigops: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

# RigOps Harness

RigOps connects GitHub activity to what happened on the bench. It links pull requests, commits and
hardware revision tags to bench runs, calibration snapshots and failing CI. It also puts coding
agents behind fixed gates that they must pass before a draft pull request can be opened.

- **Tracker**: a TypeScript service on SQLite or Postgres, fed by GitHub webhooks and bench uploads.
- **Triage UI**: one view of threads blocked by hardware or tooling, stale calibrations, failing CI
  and regression trends.
- **Harness**: a Python CLI, `rigops`, that uploads artifacts and runs agents.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/triage-dark.png">
  <img alt="Triage view listing blocked threads, stale calibrations, failing CI and bench trends" src="docs/images/triage.png">
</picture>

Opening a thread shows everything linked to it:

![Detail panel for a pull request, with its failed bench run, failing CI, hardware revision, calibration and commit](docs/images/thread.png)

*Both screenshots show the made-up demo data.*

## Try it

Needs Node 22+.

```bash
npm install
npm run build
npm run demo
```

Open <http://127.0.0.1:4310>. The demo data is made up and lives in memory.

## Run the tracker

```bash
export GITHUB_WEBHOOK_SECRET=$(openssl rand -hex 24)
export RIGOPS_UPLOAD_TOKEN=$(openssl rand -hex 24)
export RIGOPS_AGENT_SECRET=$(openssl rand -hex 24)
export DATABASE_URL=postgres://localhost/rigops   # default: ./rigops.db (SQLite)
npm start
```

Point a GitHub webhook at `/webhooks/github` with content type `application/json`, the webhook
secret, and these events: pushes, pull requests, issues, workflow runs.

The read API and UI have no login, and the server listens on `127.0.0.1` by default. Put it behind
your own authenticating proxy before exposing it.

## How things are linked

| Write this | Where | Effect |
| --- | --- | --- |
| `Hw-Rev: arm-b2` | PR or issue body | Links hardware revision `arm-b2` |
| `Bench-Run: BR-120` | PR or issue body | Links an uploaded bench run |
| `Calibration: cal-ft42` | PR or issue body | Links a calibration snapshot |
| `Blocked-by: hardware - reason` | PR or issue body | Lists the thread as blocked (`hardware` or `tooling`) |
| `blocked:hardware` | Label | The same, without a reason |
| `hw/arm-b2` | Git tag | Records which commit a hardware revision came from |

Bench runs and CI runs are also matched by commit. A pull request whose latest bench run came back
`blocked` is listed even if nobody labelled it. A link to something never uploaded is shown as
missing.

A metric counts as regressed when it is more than 10% worse than the median of earlier runs on the
same rig and revision, and also outside their normal spread. That needs at least five earlier runs.

## Upload from the bench or CI

```bash
pip install ./harness
export RIGOPS_URL=http://127.0.0.1:4310 RIGOPS_UPLOAD_TOKEN=...
rigops upload-bench examples/bench-run.json
rigops upload-calibration examples/calibration.json
```

Artifacts are immutable: sending the same file again is harmless, and changing one under the same id
is refused. In GitHub Actions:

```yaml
- uses: pateldhruv1672/rigops-harness@main
  with:
    url: ${{ vars.RIGOPS_URL }}
    token: ${{ secrets.RIGOPS_UPLOAD_TOKEN }}
    files: results/bench.json
```

## Run an agent behind gates

Add a [`rigops.toml`](examples/rigops.toml) policy to the target repository, then:

```bash
rigops agent --repo your-org/arm-firmware --issue 38 \
  --title "Filter encoder glitches" --instructions task.md \
  --agent "your-agent-cli --non-interactive" --pass-env YOUR_AGENT_API_KEY \
  --publish
```

`--agent` accepts any command that reads instructions on standard input and edits files in the
current directory, so no model vendor is built in. Without `--publish` nothing leaves the machine.

| Gate | Passes when |
| --- | --- |
| scope | Only allowed paths changed, within the size limits, with no symlinks |
| schema | No JSON Schema change breaks existing documents or readers |
| tests | Every changed file is covered by a test command, and those commands pass |
| lint, types | The configured commands pass |

What keeps this deterministic:

- The policy comes from the base commit. `rigops.toml` and `.github/` can never be edited by an agent.
- Out-of-scope changes are rejected before any command runs.
- The commit is built from the exact tree that was checked. If running the gates alters the tree,
  the run fails.
- Failed gate output goes back to the agent for a limited number of attempts.
- The tracker checks the signed evidence against its own list of required gates. Failed, partial,
  stale or replayed evidence cannot attach a pull request, and a new commit clears the ready state.

The agent gets its own worktree and a stripped environment, but it is not sandboxed: it runs as your
user. Use a container or a disposable runner for agents you do not trust.

## Development

```bash
npm run typecheck && npm run lint && npm test
TEST_DATABASE_URL=postgres://localhost/rigops_test npm test   # erases that database's tables

cd harness && pip install -e '.[dev]' && pytest && mypy && ruff check .
./scripts/smoke.sh   # from the root, after npm run build
```

import type { Db, Schema } from "./db.js";

const DAY_MS = 86_400_000;
const EXPIRING_DAYS = 7;
const HISTORY = 30;
const BASELINE = 10;
const MIN_BASELINE = 5;

export interface BlockedThread {
  repo: string;
  number: number;
  kind: "issue" | "pr";
  title: string;
  url: string;
  by: "hardware" | "tooling";
  reason: string;
  since: string;
  days: number;
}

export interface CalibrationStatus {
  id: string;
  rig: string;
  sensor_serial: string;
  hw_rev: string;
  valid_until: string;
  status: "expired" | "wrong_revision" | "expiring";
  detail: string;
}

export interface Trend {
  rig: string;
  hw_rev: string;
  metric: string;
  unit: string;
  better: "lower" | "higher";
  baseline: number;
  latest: number;
  change: number;
  regressed: boolean;
  points: { run_id: string; at: string; value: number }[];
}

export interface Triage {
  generated_at: string;
  blocked: BlockedThread[];
  calibrations: CalibrationStatus[];
  trends: Trend[];
  failing_ci: { repo: string; number: number; title: string; name: string; url: string }[];
}

export async function triage(db: Db, now: Date): Promise<Triage> {
  return {
    generated_at: now.toISOString(),
    blocked: await blockedThreads(db, now),
    calibrations: await calibrationProblems(db, now),
    trends: await trends(db),
    failing_ci: await failingCi(db),
  };
}

async function blockedThreads(db: Db, now: Date): Promise<BlockedThread[]> {
  const threads = await db.selectFrom("threads").selectAll().where("state", "=", "open").execute();
  const out: BlockedThread[] = [];
  for (const t of threads) {
    let by = t.blocked_by;
    let reason = t.blocked_reason;
    let since = t.blocked_since;
    if (!by && t.head_sha) {
      // Nobody labelled it, but the last bench attempt on this code could not run.
      const last = await db
        .selectFrom("bench_runs")
        .selectAll()
        .where("repo", "=", t.repo)
        .where("commit_sha", "=", t.head_sha)
        .orderBy("started_at", "desc")
        .limit(1)
        .executeTakeFirst();
      if (last?.result === "blocked") {
        by = "hardware";
        reason = `${last.rig} could not run ${last.id}${last.note ? `: ${last.note}` : ""}`;
        since = last.started_at;
      }
    }
    if (!by || !reason || !since) continue;
    const days = Math.max(0, Math.floor((now.getTime() - new Date(since).getTime()) / DAY_MS));
    out.push({
      repo: t.repo,
      number: t.number,
      kind: t.kind,
      title: t.title,
      url: t.url,
      by,
      reason,
      since,
      days,
    });
  }
  return out.sort((a, b) => a.since.localeCompare(b.since));
}

async function calibrationProblems(db: Db, now: Date): Promise<CalibrationStatus[]> {
  const rows = await db
    .selectFrom("calibrations")
    .select(["id", "rig", "sensor_serial", "hw_rev", "captured_at", "valid_until"])
    .orderBy("captured_at")
    .execute();
  const runs = await db
    .selectFrom("bench_runs")
    .select(["rig", "hw_rev", "started_at"])
    .orderBy("started_at")
    .execute();
  const latest = new Map(rows.map((r) => [`${r.rig} ${r.sensor_serial}`, r]));
  const mounted = new Map(runs.map((r) => [r.rig, r.hw_rev]));
  const out: CalibrationStatus[] = [];
  for (const { captured_at: _, ...row } of latest.values()) {
    const left = (new Date(row.valid_until).getTime() - now.getTime()) / DAY_MS;
    const current = mounted.get(row.rig);
    if (left < 0) {
      const days = Math.ceil(-left);
      out.push({ ...row, status: "expired", detail: `Expired ${plural(days, "day")} ago` });
    } else if (current && current !== row.hw_rev) {
      out.push({
        ...row,
        status: "wrong_revision",
        detail: `Taken on ${row.hw_rev}, but the rig now runs ${current}`,
      });
    } else if (left < EXPIRING_DAYS) {
      out.push({
        ...row,
        status: "expiring",
        detail: `Expires in ${plural(Math.ceil(left), "day")}`,
      });
    }
  }
  const order = { expired: 0, wrong_revision: 1, expiring: 2 };
  return out.sort(
    (a, b) => order[a.status] - order[b.status] || a.valid_until.localeCompare(b.valid_until),
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const hi = sorted[mid] as number;
  return sorted.length % 2 === 1 ? hi : ((sorted[mid - 1] as number) + hi) / 2;
}

/**
 * Compares the latest value with the median of the runs before it. It counts as
 * a regression only if it is worse by over 10% and also outside normal
 * run-to-run spread, so noisy metrics do not raise alarms.
 */
export function assess(
  values: number[],
  better: "lower" | "higher",
): { baseline: number; change: number; regressed: boolean } | null {
  const prior = values.slice(0, -1).slice(-BASELINE);
  const latest = values.at(-1);
  if (latest === undefined || prior.length < MIN_BASELINE) return null;
  const baseline = median(prior);
  const spread = 1.4826 * median(prior.map((v) => Math.abs(v - baseline)));
  const worse = better === "lower" ? latest - baseline : baseline - latest;
  const change = baseline === 0 ? 0 : (latest - baseline) / Math.abs(baseline);
  return {
    baseline,
    change,
    regressed: worse > 0.1 * Math.abs(baseline) && worse > 3 * spread,
  };
}

async function trends(db: Db): Promise<Trend[]> {
  const rows = await db
    .selectFrom("bench_metrics as m")
    .innerJoin("bench_runs as r", "r.id", "m.run_id")
    .select([
      "r.rig",
      "r.hw_rev",
      "r.started_at",
      "m.run_id",
      "m.name",
      "m.value",
      "m.unit",
      "m.better",
    ])
    .where("r.result", "!=", "blocked")
    .orderBy("r.started_at")
    .orderBy("m.run_id")
    .execute();
  const series = new Map<string, typeof rows>();
  for (const row of rows) {
    // Revisions differ physically, so each one keeps its own baseline.
    const key = JSON.stringify([row.rig, row.hw_rev, row.name, row.unit]);
    const list = series.get(key);
    if (list) list.push(row);
    else series.set(key, [row]);
  }
  const out: Trend[] = [];
  for (const list of series.values()) {
    const last = list.at(-1) as (typeof rows)[number];
    const result = assess(
      list.map((r) => r.value),
      last.better,
    );
    if (!result) continue;
    out.push({
      rig: last.rig,
      hw_rev: last.hw_rev,
      metric: last.name,
      unit: last.unit,
      better: last.better,
      latest: last.value,
      ...result,
      points: list
        .slice(-HISTORY)
        .map((r) => ({ run_id: r.run_id, at: r.started_at, value: r.value })),
    });
  }
  return out.sort(
    (a, b) => Number(b.regressed) - Number(a.regressed) || Math.abs(b.change) - Math.abs(a.change),
  );
}

async function failingCi(db: Db): Promise<Triage["failing_ci"]> {
  const rows = await db
    .selectFrom("threads as t")
    .innerJoin("ci_runs as c", (j) =>
      j.onRef("c.repo", "=", "t.repo").onRef("c.head_sha", "=", "t.head_sha"),
    )
    .select(["t.repo", "t.number", "t.title", "c.name", "c.url", "c.conclusion"])
    .where("t.state", "=", "open")
    .orderBy("c.updated_at")
    .execute();
  // A rerun that passed replaces the earlier failure of the same workflow.
  const latest = new Map(rows.map((r) => [`${r.repo}#${r.number} ${r.name}`, r]));
  return [...latest.values()]
    .filter((r) => r.conclusion === "failure" || r.conclusion === "timed_out")
    .map(({ conclusion: _, ...rest }) => rest);
}

export interface ThreadDetail {
  thread: Omit<Schema["threads"], "body" | "labels"> & { labels: string[] };
  commits: { sha: string; message: string; author: string }[];
  hw_revisions: { name: string; sha: string | null }[];
  bench_runs: Schema["bench_runs"][];
  calibrations: Omit<Schema["calibrations"], "document">[];
  ci_runs: Schema["ci_runs"][];
  agent_runs: (Omit<Schema["agent_runs"], "gates"> & { gates: unknown })[];
  unresolved: string[];
}

export async function threadDetail(
  db: Db,
  repo: string,
  number: number,
): Promise<ThreadDetail | null> {
  const row = await db
    .selectFrom("threads")
    .selectAll()
    .where("repo", "=", repo)
    .where("number", "=", number)
    .executeTakeFirst();
  if (!row) return null;
  const links = await db
    .selectFrom("links")
    .selectAll()
    .where("repo", "=", repo)
    .where("number", "=", number)
    .execute();
  const linked = (target: string) =>
    links.filter((l) => l.target === target).map((l) => l.target_id);

  const commits = row.branch
    ? await db
        .selectFrom("commits")
        .select(["sha", "message", "author"])
        .where("repo", "=", repo)
        .where("branch", "=", row.branch)
        .orderBy("committed_at", "desc")
        .limit(50)
        .execute()
    : [];
  const shas = [...new Set([...commits.map((c) => c.sha), row.head_sha ?? ""])];
  const benchIds = [...linked("bench_run"), ""];
  const bench = await db
    .selectFrom("bench_runs")
    .selectAll()
    .where("repo", "=", repo)
    .where((eb) => eb.or([eb("commit_sha", "in", shas), eb("id", "in", benchIds)]))
    .orderBy("started_at", "desc")
    .limit(50)
    .execute();
  const revisionNames = [...new Set([...linked("hw_rev"), ...bench.map((b) => b.hw_rev)])];
  const revisions = await db
    .selectFrom("hw_revisions")
    .select(["name", "sha"])
    .where("repo", "=", repo)
    .where("name", "in", [...revisionNames, ""])
    .execute();
  const calibrationIds = linked("calibration");
  const calibrations = await db
    .selectFrom("calibrations")
    .select(["id", "rig", "sensor_serial", "hw_rev", "captured_at", "valid_until", "sha256"])
    .where("id", "in", [...calibrationIds, ""])
    .execute();
  const ci = await db
    .selectFrom("ci_runs")
    .selectAll()
    .where("repo", "=", repo)
    .where("head_sha", "in", shas)
    .orderBy("updated_at", "desc")
    .limit(50)
    .execute();
  const agents = await db
    .selectFrom("agent_runs")
    .selectAll()
    .where("repo", "=", repo)
    .where("number", "=", number)
    .orderBy("finished_at", "desc")
    .limit(20)
    .execute();

  // Links that point at nothing are shown, since they usually mean a lost upload.
  const unresolved = [
    ...linked("bench_run")
      .filter((id) => !bench.some((b) => b.id === id))
      .map((id) => `Bench run ${id} was never uploaded`),
    ...calibrationIds
      .filter((id) => !calibrations.some((c) => c.id === id))
      .map((id) => `Calibration ${id} was never uploaded`),
    ...linked("hw_rev")
      .filter((name) => !revisions.some((r) => r.name === name))
      .map((name) => `Hardware revision ${name} has no hw/${name} tag`),
  ];
  const { body: _, labels, ...thread } = row;
  return {
    thread: { ...thread, labels: JSON.parse(labels) as string[] },
    commits,
    hw_revisions: revisionNames.map((name) => ({
      name,
      sha: revisions.find((r) => r.name === name)?.sha ?? null,
    })),
    bench_runs: bench,
    calibrations,
    ci_runs: ci,
    agent_runs: agents.map((a) => ({ ...a, gates: JSON.parse(a.gates) as unknown })),
    unresolved,
  };
}

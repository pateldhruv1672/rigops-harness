import Database from "better-sqlite3";
import { Kysely, PostgresDialect, SqliteDialect } from "kysely";
import pg from "pg";

// Every column is text, integer or double precision, so the same queries run on
// SQLite and Postgres. Times are ISO 8601 UTC strings, which sort correctly.

export interface Schema {
  deliveries: { id: string; event: string; received_at: string };
  threads: {
    repo: string;
    number: number;
    kind: "issue" | "pr";
    title: string;
    body: string;
    author: string;
    state: "open" | "closed";
    draft: number;
    merged: number;
    labels: string;
    branch: string | null;
    head_sha: string | null;
    url: string;
    updated_at: string;
    blocked_by: "hardware" | "tooling" | null;
    blocked_reason: string | null;
    blocked_since: string | null;
    agent_state: "ready" | "rejected" | null;
  };
  commits: {
    repo: string;
    sha: string;
    branch: string;
    message: string;
    author: string;
    committed_at: string;
  };
  hw_revisions: { repo: string; name: string; sha: string; tagged_at: string };
  ci_runs: {
    repo: string;
    run_id: string;
    name: string;
    head_sha: string;
    status: string;
    conclusion: string | null;
    url: string;
    updated_at: string;
  };
  bench_runs: {
    id: string;
    repo: string;
    commit_sha: string;
    hw_rev: string;
    rig: string;
    result: "pass" | "fail" | "blocked";
    started_at: string;
    log_url: string | null;
    note: string | null;
  };
  bench_metrics: {
    run_id: string;
    name: string;
    value: number;
    unit: string;
    better: "lower" | "higher";
  };
  calibrations: {
    id: string;
    rig: string;
    sensor_serial: string;
    hw_rev: string;
    captured_at: string;
    valid_until: string;
    sha256: string;
    document: string;
  };
  links: { repo: string; number: number; target: LinkTarget; target_id: string };
  agent_runs: {
    id: string;
    repo: string;
    number: number;
    base_sha: string;
    head_sha: string;
    tree_sha: string;
    status: "ready" | "rejected";
    reason: string | null;
    finished_at: string;
    gates: string;
    pr_url: string | null;
  };
}

export type LinkTarget = "hw_rev" | "bench_run" | "calibration" | "issue";
export type Db = Kysely<Schema>;

/** Postgres for `postgres://` URLs, otherwise a SQLite file path or `:memory:`. */
export async function openDb(url: string): Promise<Db> {
  const db = /^postgres(ql)?:\/\//.test(url)
    ? new Kysely<Schema>({
        dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url }) }),
      })
    : openSqlite(url);
  await migrate(db);
  return db;
}

function openSqlite(path: string): Db {
  const database = new Database(path);
  database.pragma("journal_mode = WAL");
  database.pragma("busy_timeout = 5000");
  return new Kysely<Schema>({ dialect: new SqliteDialect({ database }) });
}

type Column = "text" | "integer" | "double precision";

const TABLES: Record<keyof Schema, { key: string[]; columns: Record<string, Column | "text?"> }> = {
  deliveries: { key: ["id"], columns: { id: "text", event: "text", received_at: "text" } },
  threads: {
    key: ["repo", "number"],
    columns: {
      repo: "text",
      number: "integer",
      kind: "text",
      title: "text",
      body: "text",
      author: "text",
      state: "text",
      draft: "integer",
      merged: "integer",
      labels: "text",
      branch: "text?",
      head_sha: "text?",
      url: "text",
      updated_at: "text",
      blocked_by: "text?",
      blocked_reason: "text?",
      blocked_since: "text?",
      agent_state: "text?",
    },
  },
  commits: {
    key: ["repo", "sha", "branch"],
    columns: {
      repo: "text",
      sha: "text",
      branch: "text",
      message: "text",
      author: "text",
      committed_at: "text",
    },
  },
  hw_revisions: {
    key: ["repo", "name"],
    columns: { repo: "text", name: "text", sha: "text", tagged_at: "text" },
  },
  ci_runs: {
    key: ["repo", "run_id"],
    columns: {
      repo: "text",
      run_id: "text",
      name: "text",
      head_sha: "text",
      status: "text",
      conclusion: "text?",
      url: "text",
      updated_at: "text",
    },
  },
  bench_runs: {
    key: ["id"],
    columns: {
      id: "text",
      repo: "text",
      commit_sha: "text",
      hw_rev: "text",
      rig: "text",
      result: "text",
      started_at: "text",
      log_url: "text?",
      note: "text?",
    },
  },
  bench_metrics: {
    key: ["run_id", "name"],
    columns: {
      run_id: "text",
      name: "text",
      value: "double precision",
      unit: "text",
      better: "text",
    },
  },
  calibrations: {
    key: ["id"],
    columns: {
      id: "text",
      rig: "text",
      sensor_serial: "text",
      hw_rev: "text",
      captured_at: "text",
      valid_until: "text",
      sha256: "text",
      document: "text",
    },
  },
  links: {
    key: ["repo", "number", "target", "target_id"],
    columns: { repo: "text", number: "integer", target: "text", target_id: "text" },
  },
  agent_runs: {
    key: ["id"],
    columns: {
      id: "text",
      repo: "text",
      number: "integer",
      base_sha: "text",
      head_sha: "text",
      tree_sha: "text",
      status: "text",
      reason: "text?",
      finished_at: "text",
      gates: "text",
      pr_url: "text?",
    },
  },
};

async function migrate(db: Db): Promise<void> {
  for (const [name, table] of Object.entries(TABLES)) {
    let builder = db.schema.createTable(name).ifNotExists();
    for (const [column, type] of Object.entries(table.columns)) {
      builder =
        type === "text?"
          ? builder.addColumn(column, "text")
          : builder.addColumn(column, type, (c) => c.notNull());
    }
    await builder.addPrimaryKeyConstraint(`${name}_pk`, table.key as never[]).execute();
  }
  await db.schema
    .createIndex("bench_runs_commit")
    .ifNotExists()
    .on("bench_runs")
    .columns(["repo", "commit_sha"])
    .execute();
  await db.schema
    .createIndex("ci_runs_head")
    .ifNotExists()
    .on("ci_runs")
    .columns(["repo", "head_sha"])
    .execute();
}

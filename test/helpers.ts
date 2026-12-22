import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { buildApp } from "../src/app.js";
import { type Db, openDb } from "../src/db.js";
import { sign } from "../src/github.js";

export const NOW = new Date("2026-03-01T12:00:00.000Z");
export const REPO = "lab/arm";
export const sha = (n: number) => n.toString(16).padStart(40, "0");
export const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

const secrets = { webhookSecret: "hook", uploadToken: "upload", agentSecret: "agent" };

export interface Harness {
  app: FastifyInstance;
  db: Db;
  hook(event: string, body: object, delivery?: string): Promise<{ code: number; body: unknown }>;
  upload(url: string, body: object, token?: string): Promise<{ code: number; body: unknown }>;
  evidence(body: object, url?: string): Promise<{ code: number; body: unknown }>;
  get<T>(url: string): Promise<T>;
  close(): Promise<void>;
}

/** Runs on SQLite, or on Postgres when TEST_DATABASE_URL is set. */
export async function harness(): Promise<Harness> {
  const url = process.env.TEST_DATABASE_URL ?? ":memory:";
  const db = await openDb(url);
  if (url !== ":memory:") {
    await sql`truncate deliveries, threads, commits, hw_revisions, ci_runs, bench_runs,
      bench_metrics, calibrations, links, agent_runs`.execute(db);
  }
  const app = buildApp({ db, ...secrets, now: () => NOW });
  const post = async (target: string, body: object, headers: Record<string, string>) => {
    const response = await app.inject({
      method: "POST",
      url: target,
      payload: JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers },
    });
    return { code: response.statusCode, body: response.json() as unknown };
  };
  return {
    app,
    db,
    hook: (event, body, delivery = randomUUID()) => {
      const payload = { repository: { full_name: REPO }, ...body };
      return post("/webhooks/github", payload, {
        "x-github-event": event,
        "x-github-delivery": delivery,
        "x-hub-signature-256": sign(secrets.webhookSecret, JSON.stringify(payload)),
      });
    },
    upload: (target, body, token = secrets.uploadToken) =>
      post(target, body, { authorization: `Bearer ${token}` }),
    evidence: (body, target = "/api/agent-runs") =>
      post(target, body, {
        "x-rigops-signature": sign(secrets.agentSecret, JSON.stringify(body)),
      }),
    get: async <T>(target: string) => (await app.inject({ url: target })).json() as T,
    close: async () => {
      await app.close();
      await db.destroy();
    },
  };
}

export const pr = (number: number, extra: object = {}) => ({
  pull_request: {
    number,
    title: `PR ${number}`,
    body: "",
    state: "open",
    html_url: `https://github.com/${REPO}/pull/${number}`,
    updated_at: daysAgo(5),
    user: { login: "sam" },
    labels: [],
    head: { ref: `branch-${number}`, sha: sha(number) },
    ...extra,
  },
});

export const bench = (id: string, extra: object = {}) => ({
  id,
  repo: REPO,
  commit_sha: sha(1),
  hw_rev: "b2",
  rig: "bench-1",
  result: "pass",
  started_at: daysAgo(1),
  ...extra,
});

import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Db } from "./db.js";
import { parseBlock, parseLinks } from "./links.js";

export function sign(secret: string, body: Buffer | string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function verifySignature(secret: string, body: Buffer, header: unknown): boolean {
  if (typeof header !== "string") return false;
  const given = Buffer.from(header);
  const wanted = Buffer.from(sign(secret, body));
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const repository = z.object({ full_name: z.string() });
const time = z.string().transform((value, ctx) => {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    ctx.addIssue({ code: "custom", message: "invalid time" });
    return z.NEVER;
  }
  return parsed.toISOString();
});
const thread = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string().nullish(),
  state: z.enum(["open", "closed"]),
  html_url: z.string(),
  updated_at: time,
  user: z.object({ login: z.string() }).nullish(),
  labels: z.array(z.object({ name: z.string() })).default([]),
});

const EVENTS = {
  pull_request: z.object({
    repository,
    pull_request: thread.extend({
      draft: z.boolean().default(false),
      merged: z.boolean().nullish(),
      head: z.object({ ref: z.string(), sha: z.string() }),
    }),
  }),
  issues: z.object({ repository, issue: thread }),
  push: z.object({
    repository,
    ref: z.string(),
    after: z.string(),
    head_commit: z.object({ timestamp: time }).nullish(),
    commits: z
      .array(
        z.object({
          id: z.string(),
          message: z.string(),
          timestamp: time,
          author: z.object({ name: z.string() }),
        }),
      )
      .default([]),
  }),
  workflow_run: z.object({
    repository,
    workflow_run: z.object({
      id: z.number(),
      name: z.string().nullish(),
      head_sha: z.string(),
      status: z.string(),
      conclusion: z.string().nullish(),
      html_url: z.string(),
      updated_at: time,
    }),
  }),
};

type EventName = keyof typeof EVENTS;
type Payload<E extends EventName> = z.infer<(typeof EVENTS)[E]>;
export type Outcome = "applied" | "duplicate" | "ignored";

const NULL_SHA = /^0+$/;

/** Applies one webhook delivery. Redelivery and out-of-order arrival are both safe. */
export async function applyEvent(
  db: Db,
  deliveryId: string,
  event: string,
  payload: unknown,
  now: Date,
): Promise<Outcome> {
  if (!(event in EVENTS)) return "ignored";
  const name = event as EventName;
  const data = EVENTS[name].parse(payload);
  return db.transaction().execute(async (tx) => {
    const fresh = await tx
      .insertInto("deliveries")
      .values({ id: deliveryId, event, received_at: now.toISOString() })
      .onConflict((c) => c.doNothing())
      .returning("id")
      .executeTakeFirst();
    if (!fresh) return "duplicate";
    switch (name) {
      case "pull_request": {
        const { repository: repo, pull_request: pr } = data as Payload<"pull_request">;
        await saveThread(tx, repo.full_name, "pr", pr, {
          draft: Number(pr.draft),
          merged: Number(pr.merged ?? false),
          branch: pr.head.ref,
          head_sha: pr.head.sha,
        });
        break;
      }
      case "issues": {
        const { repository: repo, issue } = data as Payload<"issues">;
        await saveThread(tx, repo.full_name, "issue", issue, {
          draft: 0,
          merged: 0,
          branch: null,
          head_sha: null,
        });
        break;
      }
      case "push":
        await savePush(tx, data as Payload<"push">, now);
        break;
      case "workflow_run":
        await saveCiRun(tx, data as Payload<"workflow_run">);
        break;
    }
    return "applied";
  });
}

async function saveThread(
  db: Db,
  repo: string,
  kind: "issue" | "pr",
  item: z.infer<typeof thread>,
  extra: { draft: number; merged: number; branch: string | null; head_sha: string | null },
): Promise<void> {
  const previous = await db
    .selectFrom("threads")
    .select(["updated_at", "blocked_by", "blocked_since", "head_sha", "agent_state"])
    .where("repo", "=", repo)
    .where("number", "=", item.number)
    .executeTakeFirst();
  if (previous && previous.updated_at > item.updated_at) return; // late delivery of older state

  const labels = item.labels.map((l) => l.name);
  const body = item.body ?? "";
  const block = item.state === "open" ? parseBlock(labels, body) : null;
  const stillBlocked = block && previous?.blocked_by === block.by;
  const values = {
    repo,
    number: item.number,
    kind,
    title: item.title,
    body,
    author: item.user?.login ?? "ghost",
    state: item.state,
    labels: JSON.stringify(labels),
    url: item.html_url,
    updated_at: item.updated_at,
    blocked_by: block?.by ?? null,
    blocked_reason: block?.reason ?? null,
    blocked_since: block ? (stillBlocked ? previous.blocked_since : item.updated_at) : null,
    // Gate evidence covers one exact commit, so any new head clears it.
    agent_state: previous && previous.head_sha === extra.head_sha ? previous.agent_state : null,
    ...extra,
  };
  await db
    .insertInto("threads")
    .values(values)
    .onConflict((c) => c.columns(["repo", "number"]).doUpdateSet(values))
    .execute();

  await db.deleteFrom("links").where("repo", "=", repo).where("number", "=", item.number).execute();
  const links = parseLinks(body);
  if (links.length > 0) {
    await db
      .insertInto("links")
      .values(links.map((l) => ({ repo, number: item.number, target: l.target, target_id: l.id })))
      .execute();
  }
}

async function savePush(db: Db, push: Payload<"push">, now: Date): Promise<void> {
  const repo = push.repository.full_name;
  const tag = /^refs\/tags\/hw\/(.+)$/.exec(push.ref);
  if (tag) {
    const name = tag[1] as string;
    if (NULL_SHA.test(push.after)) {
      await db
        .deleteFrom("hw_revisions")
        .where("repo", "=", repo)
        .where("name", "=", name)
        .execute();
      return;
    }
    const values = {
      repo,
      name,
      sha: push.after,
      tagged_at: push.head_commit?.timestamp ?? now.toISOString(),
    };
    await db
      .insertInto("hw_revisions")
      .values(values)
      .onConflict((c) => c.columns(["repo", "name"]).doUpdateSet(values))
      .execute();
    return;
  }
  const branch = /^refs\/heads\/(.+)$/.exec(push.ref)?.[1];
  if (!branch || push.commits.length === 0) return;
  await db
    .insertInto("commits")
    .values(
      push.commits.map((c) => ({
        repo,
        sha: c.id,
        branch,
        message: c.message,
        author: c.author.name,
        committed_at: c.timestamp,
      })),
    )
    .onConflict((c) => c.doNothing())
    .execute();
}

async function saveCiRun(db: Db, data: Payload<"workflow_run">): Promise<void> {
  const run = data.workflow_run;
  const values = {
    repo: data.repository.full_name,
    run_id: String(run.id),
    name: run.name ?? "workflow",
    head_sha: run.head_sha,
    status: run.status,
    conclusion: run.conclusion ?? null,
    url: run.html_url,
    updated_at: run.updated_at,
  };
  await db
    .insertInto("ci_runs")
    .values(values)
    .onConflict((c) =>
      c
        .columns(["repo", "run_id"])
        .doUpdateSet(values)
        .where("ci_runs.updated_at", "<=", run.updated_at),
    )
    .execute();
}

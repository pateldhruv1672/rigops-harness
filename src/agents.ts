import { z } from "zod";
import type { Db } from "./db.js";

/** Every gate must be present and passed. The server holds this list, not the harness. */
export const REQUIRED_GATES = ["scope", "tests", "lint", "types", "schema"] as const;
const MAX_AGE_MS = 60 * 60 * 1000;
const MAX_SKEW_MS = 5 * 60 * 1000;

const sha = z.string().regex(/^[0-9a-f]{40}$/);

export const evidenceSchema = z.strictObject({
  id: z.uuid(),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  number: z.number().int().positive(),
  base_sha: sha,
  head_sha: sha,
  tree_sha: sha,
  finished_at: z.iso.datetime({ offset: true }),
  gates: z.array(
    z.strictObject({
      name: z.string().max(50),
      passed: z.boolean(),
      detail: z.string().max(4000),
      duration_ms: z.number().int().nonnegative(),
    }),
  ),
});
export type Evidence = z.infer<typeof evidenceSchema>;

/** Returns why the evidence is insufficient, or null when it is complete. */
export function judge(evidence: Evidence, now: Date): string | null {
  const age = now.getTime() - new Date(evidence.finished_at).getTime();
  if (age > MAX_AGE_MS) return "evidence is more than an hour old";
  if (age < -MAX_SKEW_MS) return "evidence is dated in the future";
  if (evidence.base_sha === evidence.head_sha) return "no change was made";
  const names = evidence.gates.map((g) => g.name);
  if (new Set(names).size !== names.length) return "a gate is reported twice";
  const missing = REQUIRED_GATES.filter((g) => !names.includes(g));
  if (missing.length > 0) return `missing gates: ${missing.join(", ")}`;
  const failed = evidence.gates.filter((g) => !g.passed).map((g) => g.name);
  return failed.length > 0 ? `failed gates: ${failed.join(", ")}` : null;
}

export type Verdict = { status: "ready" | "rejected"; reason: string | null; replay: boolean };

export async function recordEvidence(db: Db, evidence: Evidence, now: Date): Promise<Verdict> {
  const reason = judge(evidence, now);
  const status = reason === null ? "ready" : "rejected";
  return db.transaction().execute(async (tx) => {
    const { gates, finished_at, ...rest } = evidence;
    const inserted = await tx
      .insertInto("agent_runs")
      .values({
        ...rest,
        finished_at: new Date(finished_at).toISOString(),
        gates: JSON.stringify(gates),
        status,
        reason,
        pr_url: null,
      })
      .onConflict((c) => c.doNothing())
      .returning("id")
      .executeTakeFirst();
    if (!inserted) return { status: "rejected", reason: "run id was already used", replay: true };
    await tx
      .updateTable("threads")
      .set({ agent_state: status })
      .where("repo", "=", evidence.repo)
      .where("number", "=", evidence.number)
      .execute();
    return { status, reason, replay: false };
  });
}

/** Records the draft PR. Fails unless this exact run passed its gates. */
export async function attachPullRequest(db: Db, id: string, url: string): Promise<boolean> {
  const updated = await db
    .updateTable("agent_runs")
    .set({ pr_url: url })
    .where("id", "=", id)
    .where("status", "=", "ready")
    .where("pr_url", "is", null)
    .returning("id")
    .executeTakeFirst();
  return updated !== undefined;
}

import { createHash } from "node:crypto";
import { z } from "zod";
import type { Db } from "./db.js";

const id = z.string().regex(/^[\w./-]{1,100}$/);
const repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const time = z.iso.datetime({ offset: true }).transform((v) => new Date(v).toISOString());

export const benchRunSchema = z.strictObject({
  id,
  repo,
  commit_sha: sha,
  hw_rev: id,
  rig: id,
  result: z.enum(["pass", "fail", "blocked"]),
  started_at: time,
  log_url: z.url({ protocol: /^https?$/ }).nullish(),
  note: z.string().max(2000).nullish(),
  metrics: z
    .record(
      id,
      z.strictObject({
        value: z.number(),
        unit: z.string().max(20),
        better: z.enum(["lower", "higher"]),
      }),
    )
    .default({}),
});

export const calibrationSchema = z.strictObject({
  id,
  rig: id,
  sensor_serial: id,
  hw_rev: id,
  captured_at: time,
  valid_until: time,
  document: z.record(z.string(), z.unknown()),
});

/** Artifacts are immutable: the same id may be sent again only with the same content. */
export class ConflictError extends Error {}

export async function saveBenchRun(db: Db, run: z.infer<typeof benchRunSchema>): Promise<boolean> {
  const { metrics, ...rest } = run;
  const row = { ...rest, log_url: run.log_url ?? null, note: run.note ?? null };
  return db.transaction().execute(async (tx) => {
    const inserted = await tx
      .insertInto("bench_runs")
      .values(row)
      .onConflict((c) => c.doNothing())
      .returning("id")
      .executeTakeFirst();
    const wanted = Object.entries(metrics)
      .map(([name, m]) => ({ run_id: run.id, name, ...m }))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    if (!inserted) {
      const saved = await tx
        .selectFrom("bench_runs")
        .selectAll()
        .where("id", "=", run.id)
        .executeTakeFirstOrThrow();
      const savedMetrics = await tx
        .selectFrom("bench_metrics")
        .selectAll()
        .where("run_id", "=", run.id)
        .execute();
      savedMetrics.sort((a, b) => (a.name < b.name ? -1 : 1));
      if (!same(saved, row) || !sameList(savedMetrics, wanted)) {
        throw new ConflictError(`bench run ${run.id} already exists with different content`);
      }
      return false;
    }
    if (wanted.length > 0) await tx.insertInto("bench_metrics").values(wanted).execute();
    return true;
  });
}

export async function saveCalibration(
  db: Db,
  calibration: z.infer<typeof calibrationSchema>,
): Promise<boolean> {
  const document = JSON.stringify(calibration.document);
  const row = {
    ...calibration,
    document,
    sha256: createHash("sha256").update(document).digest("hex"),
  };
  const inserted = await db
    .insertInto("calibrations")
    .values(row)
    .onConflict((c) => c.doNothing())
    .returning("id")
    .executeTakeFirst();
  if (inserted) return true;
  const saved = await db
    .selectFrom("calibrations")
    .selectAll()
    .where("id", "=", row.id)
    .executeTakeFirstOrThrow();
  if (!same(saved, row)) {
    throw new ConflictError(`calibration ${row.id} already exists with different content`);
  }
  return false;
}

function same<T extends object>(a: T, b: T): boolean {
  const keys = Object.keys(b) as (keyof T)[];
  return keys.every((k) => a[k] === b[k]);
}

function sameList<T extends object>(a: T[], b: T[]): boolean {
  return a.length === b.length && a.every((item, i) => same(item, b[i] as T));
}

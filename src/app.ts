import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { ZodError, z } from "zod";
import { attachPullRequest, evidenceSchema, recordEvidence } from "./agents.js";
import {
  benchRunSchema,
  ConflictError,
  calibrationSchema,
  saveBenchRun,
  saveCalibration,
} from "./artifacts.js";
import type { Db } from "./db.js";
import { applyEvent, verifySignature } from "./github.js";
import { threadDetail, triage } from "./triage.js";

export interface Options {
  db: Db;
  webhookSecret: string;
  uploadToken: string;
  agentSecret: string;
  now?: () => Date;
  logger?: boolean;
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export function buildApp(options: Options): FastifyInstance {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 5 * 1024 * 1024 });

  // Signatures cover the exact bytes, so bodies stay raw until they are checked.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) =>
    done(null, body),
  );

  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof ZodError) {
      const issue = error.issues[0];
      const where = issue?.path.join(".") || "body";
      return reply.code(422).send({ error: `${where}: ${issue?.message ?? "invalid"}` });
    }
    if (error instanceof ConflictError) return reply.code(409).send({ error: error.message });
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) app.log.error(error);
    const message = status >= 500 ? "internal error" : (error as Error).message;
    return reply.code(status).send({ error: message });
  });

  const raw = (req: FastifyRequest): Buffer => {
    if (!Buffer.isBuffer(req.body)) throw new HttpError(400, "a JSON body is required");
    return req.body;
  };
  const json = (body: Buffer): unknown => {
    try {
      return JSON.parse(body.toString("utf8"));
    } catch {
      throw new HttpError(400, "body is not valid JSON");
    }
  };
  const uploaded = (req: FastifyRequest): unknown => {
    const given = Buffer.from(req.headers.authorization ?? "");
    const wanted = Buffer.from(`Bearer ${options.uploadToken}`);
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
      throw new HttpError(401, "invalid upload token");
    }
    return json(raw(req));
  };
  const signedByHarness = (req: FastifyRequest): unknown => {
    const body = raw(req);
    if (!verifySignature(options.agentSecret, body, req.headers["x-rigops-signature"])) {
      throw new HttpError(401, "invalid harness signature");
    }
    return json(body);
  };

  app.get("/api/health", async () => {
    await db.selectFrom("deliveries").select("id").limit(1).execute();
    return { ok: true };
  });

  app.post("/webhooks/github", async (req, reply) => {
    const body = raw(req);
    if (!verifySignature(options.webhookSecret, body, req.headers["x-hub-signature-256"])) {
      throw new HttpError(401, "invalid webhook signature");
    }
    const headers = z
      .object({ "x-github-delivery": z.string().min(1), "x-github-event": z.string().min(1) })
      .parse(req.headers);
    const outcome = await applyEvent(
      db,
      headers["x-github-delivery"],
      headers["x-github-event"],
      json(body),
      now(),
    );
    return reply.code(202).send({ outcome });
  });

  app.post("/api/bench-runs", async (req, reply) => {
    const created = await saveBenchRun(db, benchRunSchema.parse(uploaded(req)));
    return reply.code(created ? 201 : 200).send({ created });
  });

  app.post("/api/calibrations", async (req, reply) => {
    const created = await saveCalibration(db, calibrationSchema.parse(uploaded(req)));
    return reply.code(created ? 201 : 200).send({ created });
  });

  app.post("/api/agent-runs", async (req, reply) => {
    const verdict = await recordEvidence(db, evidenceSchema.parse(signedByHarness(req)), now());
    const code = verdict.status === "ready" ? 201 : verdict.replay ? 409 : 422;
    return reply.code(code).send({ status: verdict.status, error: verdict.reason });
  });

  app.post("/api/agent-runs/pull-request", async (req) => {
    const input = z
      .strictObject({ id: z.uuid(), url: z.url({ protocol: /^https$/ }) })
      .parse(signedByHarness(req));
    if (!(await attachPullRequest(db, input.id, input.url))) {
      throw new HttpError(409, "run is unknown, was rejected, or already has a pull request");
    }
    return { ok: true };
  });

  app.get("/api/triage", async () => triage(db, now()));

  app.get("/api/threads/:owner/:name/:number", async (req) => {
    const p = z
      .object({ owner: z.string(), name: z.string(), number: z.coerce.number().int() })
      .parse(req.params);
    const detail = await threadDetail(db, `${p.owner}/${p.name}`, p.number);
    if (!detail) throw new HttpError(404, "no such issue or pull request");
    return detail;
  });

  const web = fileURLToPath(new URL("../dist/web", import.meta.url));
  if (existsSync(web)) app.register(fastifyStatic, { root: web });
  return app;
}

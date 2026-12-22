import { z } from "zod";
import { buildApp } from "./app.js";
import { openDb } from "./db.js";

const secret = z.string().min(16, "must be at least 16 characters");
const parsed = z
  .object({
    DATABASE_URL: z.string().default("rigops.db"),
    HOST: z.string().default("127.0.0.1"),
    PORT: z.coerce.number().int().default(4310),
    GITHUB_WEBHOOK_SECRET: secret,
    RIGOPS_UPLOAD_TOKEN: secret,
    RIGOPS_AGENT_SECRET: secret,
  })
  .safeParse(process.env);
if (!parsed.success) {
  for (const issue of parsed.error.issues) {
    console.error(`${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(2);
}
const env = parsed.data;

const db = await openDb(env.DATABASE_URL);
const app = buildApp({
  db,
  webhookSecret: env.GITHUB_WEBHOOK_SECRET,
  uploadToken: env.RIGOPS_UPLOAD_TOKEN,
  agentSecret: env.RIGOPS_AGENT_SECRET,
  logger: true,
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app
      .close()
      .then(() => db.destroy())
      .then(() => process.exit(0));
  });
}
await app.listen({ host: env.HOST, port: env.PORT });

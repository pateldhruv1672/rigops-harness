// Seeds an in-memory tracker through the same signed endpoints that production
// uses, then serves the UI. All data here is made up.
import { createHash, randomUUID } from "node:crypto";
import { buildApp } from "./app.js";
import { openDb } from "./db.js";
import { sign } from "./github.js";

const secrets = {
  webhookSecret: "demo-webhook",
  uploadToken: "demo-upload",
  agentSecret: "demo-agent",
};
const DAY = 86_400_000;
const REPO = "demo-lab/arm-firmware";
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const sha = (n: number) => createHash("sha1").update(`demo ${n}`).digest("hex");

const app = buildApp({ db: await openDb(":memory:"), ...secrets });

async function post(url: string, body: unknown, headers: Record<string, string>): Promise<void> {
  const response = await app.inject({
    method: "POST",
    url,
    payload: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });
  if (response.statusCode >= 300 && response.statusCode !== 422) {
    throw new Error(`${url}: ${response.statusCode} ${response.body}`);
  }
}
const hook = (event: string, body: object) => {
  const payload = { repository: { full_name: REPO }, ...body };
  return post("/webhooks/github", payload, {
    "x-github-event": event,
    "x-github-delivery": randomUUID(),
    "x-hub-signature-256": sign(secrets.webhookSecret, JSON.stringify(payload)),
  });
};
const upload = (url: string, body: unknown) =>
  post(url, body, { authorization: `Bearer ${secrets.uploadToken}` });

const pull = (
  number: number,
  title: string,
  branch: string,
  days: number,
  body: string,
  labels: string[] = [],
) =>
  hook("pull_request", {
    pull_request: {
      number,
      title,
      body,
      state: "open",
      draft: false,
      html_url: `https://github.com/${REPO}/pull/${number}`,
      updated_at: ago(days),
      user: { login: "sam" },
      labels: labels.map((name) => ({ name })),
      head: { ref: branch, sha: sha(number) },
    },
  });
const push = (ref: string, n: number, message: string, days: number) =>
  hook("push", {
    ref,
    after: sha(n),
    head_commit: { timestamp: ago(days) },
    commits: [{ id: sha(n), message, timestamp: ago(days), author: { name: "Sam" } }],
  });
const ci = (n: number, conclusion: string, days: number) =>
  hook("workflow_run", {
    workflow_run: {
      id: 9000 + n,
      name: "firmware-tests",
      head_sha: sha(n),
      status: "completed",
      conclusion,
      html_url: `https://github.com/${REPO}/actions/runs/${9000 + n}`,
      updated_at: ago(days),
    },
  });

await push("refs/tags/hw/arm-b1", 1, "Arm B1 bring-up", 90);
await push("refs/tags/hw/arm-b2", 2, "Arm B2 bring-up", 25);
await push("refs/heads/current-loop", 41, "Raise current loop bandwidth", 3);
await pull(
  41,
  "Raise current loop bandwidth to 2 kHz",
  "current-loop",
  3,
  "Hw-Rev: arm-b2\nBench-Run: BR-120\nCalibration: cal-ft42-b1",
);
await ci(41, "failure", 3);
await push("refs/heads/brake-timing", 43, "Shorten brake release", 6);
await pull(
  43,
  "Shorten brake release delay",
  "brake-timing",
  6,
  "Blocked-by: hardware - B2 brake boards arrive with the next build\nHw-Rev: arm-b2",
);
await pull(44, "Read torque offsets at boot", "torque-offsets", 2, "Bench-Run: BR-131");
await push("refs/heads/torque-offsets", 44, "Read torque offsets at boot", 2);
await ci(44, "success", 2);
await hook("issues", {
  issue: {
    number: 38,
    title: "Encoder glitches above 60 °C",
    body: "Seen twice on the soak rig.",
    state: "open",
    html_url: `https://github.com/${REPO}/issues/38`,
    updated_at: ago(12),
    user: { login: "ana" },
    labels: [{ name: "blocked:tooling" }],
  },
});

const overshoot = [4.1, 4.3, 4.0, 4.2, 4.1, 4.4, 4.2, 4.1, 4.3, 6.2];
const settle = [31, 33, 30, 32, 31, 32, 30, 31, 33, 32];
const bandwidth = [410, 405, 412, 408, 409, 411, 407, 410, 406, 344];
for (let i = 0; i < overshoot.length; i++) {
  await upload("/api/bench-runs", {
    id: `BR-${111 + i}`,
    repo: REPO,
    commit_sha: i === 9 ? sha(41) : sha(100 + i),
    hw_rev: "arm-b2",
    rig: "bench-1",
    result: i === 9 ? "fail" : "pass",
    started_at: ago(21 - i * 2),
    note: i === 9 ? "Overshoot above the 5 % limit" : null,
    metrics: {
      step_overshoot: { value: overshoot[i], unit: "%", better: "lower" },
      settle_time: { value: settle[i], unit: "ms", better: "lower" },
      loop_bandwidth: { value: bandwidth[i], unit: "Hz", better: "higher" },
    },
  });
}
await upload("/api/bench-runs", {
  id: "BR-131",
  repo: REPO,
  commit_sha: sha(44),
  hw_rev: "arm-b2",
  rig: "bench-2",
  result: "blocked",
  started_at: ago(1.5),
  note: "load cell amplifier has no power",
});
for (const [id, rig, sensor, hw, taken, until] of [
  ["cal-ft42-b1", "bench-1", "FT-0042", "arm-b1", 80, -40],
  ["cal-ft17-b2", "bench-2", "FT-0017", "arm-b2", 200, 9],
  ["cal-enc3-b2", "bench-1", "ENC-0003", "arm-b2", 27, -3],
] as const) {
  await upload("/api/calibrations", {
    id,
    rig,
    sensor_serial: sensor,
    hw_rev: hw,
    captured_at: ago(taken),
    valid_until: ago(until),
    document: { bias: 12.4, gain: 0.0101, unit: "N" },
  });
}
for (const typesPass of [false, true]) {
  const body = {
    id: randomUUID(),
    repo: REPO,
    number: 38,
    base_sha: sha(2),
    head_sha: sha(typesPass ? 51 : 50),
    tree_sha: sha(52),
    finished_at: new Date(Date.now() - (typesPass ? 1000 : 600_000)).toISOString(),
    gates: ["scope", "tests", "lint", "types", "schema"].map((name) => ({
      name,
      passed: name !== "types" || typesPass,
      detail: name === "types" && !typesPass ? "encoder.py:41: incompatible return type" : "ok",
      duration_ms: 800,
    })),
  };
  await post("/api/agent-runs", body, {
    "x-rigops-signature": sign(secrets.agentSecret, JSON.stringify(body)),
  });
}

const port = Number(process.env.PORT ?? 4310);
await app.listen({ host: process.env.HOST ?? "127.0.0.1", port });
console.log(`Demo tracker on http://127.0.0.1:${port}`);

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ThreadDetail, Triage } from "../src/triage.js";
import { bench, daysAgo, type Harness, harness, NOW, pr, REPO, sha } from "./helpers.js";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

const triage = () => h.get<Triage>("/api/triage");
const detail = (n: number) => h.get<ThreadDetail>(`/api/threads/${REPO}/${n}`);

describe("webhooks", () => {
  it("rejects a bad signature", async () => {
    const response = await h.app.inject({
      method: "POST",
      url: "/webhooks/github",
      payload: "{}",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=00" },
    });
    expect(response.statusCode).toBe(401);
  });

  it("applies each delivery once and ignores other events", async () => {
    expect((await h.hook("pull_request", pr(1), "d1")).body).toEqual({ outcome: "applied" });
    expect((await h.hook("pull_request", pr(1), "d1")).body).toEqual({ outcome: "duplicate" });
    expect((await h.hook("star", {})).body).toEqual({ outcome: "ignored" });
  });

  it("keeps the newest state when deliveries arrive out of order", async () => {
    await h.hook("pull_request", pr(1, { title: "new", updated_at: daysAgo(1) }));
    await h.hook("pull_request", pr(1, { title: "old", updated_at: daysAgo(2) }));
    expect((await detail(1)).thread.title).toBe("new");
  });

  it("names the field when a payload is malformed", async () => {
    const response = await h.hook("pull_request", { pull_request: { number: "x" } });
    expect(response.code).toBe(422);
    expect(JSON.stringify(response.body)).toContain("pull_request.number");
  });
});

describe("linking", () => {
  it("joins a pull request to commits, CI, bench runs, calibrations and revisions", async () => {
    await h.hook("push", {
      ref: "refs/tags/hw/b2",
      after: sha(9),
      head_commit: { timestamp: daysAgo(9) },
    });
    await h.hook("push", {
      ref: "refs/heads/branch-1",
      after: sha(1),
      commits: [{ id: sha(5), message: "fix", timestamp: daysAgo(6), author: { name: "Sam" } }],
    });
    await h.hook("workflow_run", {
      workflow_run: {
        id: 7,
        name: "ci",
        head_sha: sha(1),
        status: "completed",
        conclusion: "failure",
        html_url: "https://x.test",
        updated_at: daysAgo(4),
      },
    });
    await h.upload("/api/bench-runs", bench("BR-1", { commit_sha: sha(5) }));
    await h.upload("/api/bench-runs", bench("BR-2", { commit_sha: sha(77) }));
    await h.upload("/api/bench-runs", bench("BR-3", { commit_sha: sha(78) }));
    await h.upload("/api/calibrations", {
      id: "cal-1",
      rig: "bench-1",
      sensor_serial: "FT-1",
      hw_rev: "b2",
      captured_at: daysAgo(3),
      valid_until: daysAgo(-90),
      document: { gain: 2 },
    });
    const body = "Bench-Run: BR-2, BR-404\nCalibration: cal-1";
    await h.hook("pull_request", pr(1, { body }));

    const d = await detail(1);
    expect(d.commits.map((c) => c.sha)).toEqual([sha(5)]);
    // BR-1 by commit, BR-2 by trailer; BR-3 is unrelated.
    expect(d.bench_runs.map((b) => b.id).sort()).toEqual(["BR-1", "BR-2"]);
    expect(d.calibrations.map((c) => c.id)).toEqual(["cal-1"]);
    expect(d.hw_revisions).toEqual([{ name: "b2", sha: sha(9) }]);
    expect(d.ci_runs).toHaveLength(1);
    expect(d.unresolved).toEqual(["Bench run BR-404 was never uploaded"]);
    expect((await triage()).failing_ci.map((c) => c.number)).toEqual([1]);
  });
});

describe("uploads", () => {
  it("requires the token and keeps artifacts immutable", async () => {
    expect((await h.upload("/api/bench-runs", bench("BR-1"), "wrong")).code).toBe(401);
    expect((await h.upload("/api/bench-runs", bench("BR-1"))).code).toBe(201);
    expect((await h.upload("/api/bench-runs", bench("BR-1"))).code).toBe(200);
    expect((await h.upload("/api/bench-runs", bench("BR-1", { result: "fail" }))).code).toBe(409);
    const metrics = { m: { value: 1, unit: "s", better: "lower" } };
    expect((await h.upload("/api/bench-runs", bench("BR-1", { metrics }))).code).toBe(409);
  });
  it("rejects unknown fields and script URLs", async () => {
    expect((await h.upload("/api/bench-runs", bench("BR-1", { oops: 1 }))).code).toBe(422);
    const run = bench("BR-1", { log_url: "javascript:alert(1)" });
    expect((await h.upload("/api/bench-runs", run)).code).toBe(422);
  });
});

describe("triage", () => {
  it("lists blocked threads oldest first and keeps the original start", async () => {
    const labels = [{ name: "blocked:hardware" }];
    await h.hook("pull_request", pr(1, { labels, updated_at: daysAgo(10) }));
    await h.hook("pull_request", pr(1, { labels, title: "edited", updated_at: daysAgo(1) }));
    await h.hook("pull_request", pr(2, { updated_at: daysAgo(3) }));
    await h.upload(
      "/api/bench-runs",
      bench("BR-9", { commit_sha: sha(2), result: "blocked", note: "no power" }),
    );
    const { blocked } = await triage();
    expect(blocked.map((b) => [b.number, b.by, b.days])).toEqual([
      [1, "hardware", 10],
      [2, "hardware", 1],
    ]);
    expect(blocked[1]?.reason).toContain("no power");

    await h.hook("pull_request", pr(1, { labels, state: "closed", updated_at: daysAgo(0) }));
    await h.upload(
      "/api/bench-runs",
      bench("BR-10", { commit_sha: sha(2), started_at: daysAgo(0) }),
    );
    expect((await triage()).blocked).toEqual([]);
  });

  it("flags expired, mismatched and expiring calibrations, latest per sensor", async () => {
    await h.upload("/api/bench-runs", bench("BR-1", { hw_rev: "b2" }));
    const cal = (id: string, serial: string, hw: string, taken: number, left: number) =>
      h.upload("/api/calibrations", {
        id,
        rig: "bench-1",
        sensor_serial: serial,
        hw_rev: hw,
        captured_at: daysAgo(taken),
        valid_until: daysAgo(-left),
        document: {},
      });
    await cal("a-old", "A", "b2", 50, -20);
    await cal("a-new", "A", "b2", 5, 60);
    await cal("b", "B", "b2", 90, -2);
    await cal("c", "C", "b1", 9, 60);
    await cal("d", "D", "b2", 9, 3);
    const { calibrations } = await triage();
    expect(calibrations.map((c) => [c.id, c.status])).toEqual([
      ["b", "expired"],
      ["c", "wrong_revision"],
      ["d", "expiring"],
    ]);
  });

  it("detects a regression separately per hardware revision", async () => {
    for (let i = 0; i < 7; i++) {
      const metrics = { overshoot: { value: i === 6 ? 9 : 4, unit: "%", better: "lower" } };
      await h.upload("/api/bench-runs", bench(`N-${i}`, { started_at: daysAgo(20 - i), metrics }));
      const other = { overshoot: { value: 9, unit: "%", better: "lower" } };
      await h.upload(
        "/api/bench-runs",
        bench(`O-${i}`, { started_at: daysAgo(40 - i), hw_rev: "b1", metrics: other }),
      );
    }
    const { trends } = await triage();
    expect(trends.map((t) => [t.hw_rev, t.regressed])).toEqual([
      ["b2", true],
      ["b1", false],
    ]);
    expect(trends[0]?.baseline).toBe(4);
  });
});

describe("agent evidence", () => {
  const gates = ["scope", "tests", "lint", "types", "schema"].map((name) => ({
    name,
    passed: true,
    detail: "",
    duration_ms: 1,
  }));
  const run = (extra: object = {}) => ({
    id: randomUUID(),
    repo: REPO,
    number: 1,
    base_sha: sha(1),
    head_sha: sha(2),
    tree_sha: sha(3),
    finished_at: NOW.toISOString(),
    gates,
    ...extra,
  });

  it("accepts a complete run, once, and lets it attach one pull request", async () => {
    await h.hook("pull_request", pr(1));
    const evidence = run();
    expect((await h.evidence(evidence)).code).toBe(201);
    expect((await h.evidence(evidence)).code).toBe(409);
    expect((await detail(1)).thread.agent_state).toBe("ready");
    const attach = { id: evidence.id, url: "https://github.com/lab/arm/pull/2" };
    expect((await h.evidence(attach, "/api/agent-runs/pull-request")).code).toBe(200);
    expect((await h.evidence(attach, "/api/agent-runs/pull-request")).code).toBe(409);

    // A new commit was not covered by those gates.
    const head = { ref: "branch-1", sha: sha(99) };
    await h.hook("pull_request", pr(1, { head, updated_at: daysAgo(0) }));
    expect((await detail(1)).thread.agent_state).toBeNull();
  });

  it.each([
    ["a missing gate", { gates: gates.slice(1) }, "missing gates: scope"],
    [
      "a failed gate",
      { gates: gates.map((g) => ({ ...g, passed: g.name !== "types" })) },
      "failed gates: types",
    ],
    ["a repeated gate", { gates: [...gates, gates[0]] }, "reported twice"],
    ["old evidence", { finished_at: daysAgo(1) }, "more than an hour old"],
    ["no change", { head_sha: sha(1) }, "no change"],
  ])("rejects %s and blocks its pull request", async (_name, extra, reason) => {
    const evidence = run(extra);
    const response = await h.evidence(evidence);
    expect(response.code).toBe(422);
    expect(JSON.stringify(response.body)).toContain(reason);
    const attach = { id: evidence.id, url: "https://github.com/lab/arm/pull/2" };
    expect((await h.evidence(attach, "/api/agent-runs/pull-request")).code).toBe(409);
  });

  it("does not accept the upload token in place of a signature", async () => {
    expect((await h.upload("/api/agent-runs", run())).code).toBe(401);
  });
});

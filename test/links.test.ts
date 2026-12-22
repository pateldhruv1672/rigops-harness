import { describe, expect, it } from "vitest";
import { parseBlock, parseLinks } from "../src/links.js";
import { assess } from "../src/triage.js";

describe("parseLinks", () => {
  it("reads trailers and closing keywords once each", () => {
    const text = "Fixes #12, closes #13\r\nHw-Rev: arm-b2\nbench-run: BR-1, BR-2\nBench-Run: BR-1";
    expect(parseLinks(text)).toEqual([
      { target: "issue", id: "12" },
      { target: "issue", id: "13" },
      { target: "hw_rev", id: "arm-b2" },
      { target: "bench_run", id: "BR-1" },
      { target: "bench_run", id: "BR-2" },
    ]);
  });
  it("ignores mentions and unsafe ids", () => {
    expect(parseLinks("see #4 and the Bench-Run: BR-1 trailer\nBench-Run: <script>")).toEqual([]);
  });
});

describe("parseBlock", () => {
  it("prefers the written reason over a label", () => {
    expect(parseBlock(["blocked:tooling"], "Blocked-by: hardware - no boards")).toEqual({
      by: "hardware",
      reason: "no boards",
    });
    expect(parseBlock(["Blocked: tooling"], "")?.by).toBe("tooling");
    expect(parseBlock(["bug"], "not blocked-by: hardware")).toBeNull();
  });
});

describe("assess", () => {
  const steady = [10, 10.1, 9.9, 10, 10.1, 9.9];
  it("respects which direction is better", () => {
    expect(assess([...steady, 13], "lower")?.regressed).toBe(true);
    expect(assess([...steady, 13], "higher")?.regressed).toBe(false);
    expect(assess([...steady, 7], "higher")?.regressed).toBe(true);
  });
  it("does not flag values inside a noisy metric's spread", () => {
    expect(assess([10, 14, 6, 13, 7, 10, 13], "lower")?.regressed).toBe(false);
  });
  it("needs enough history", () => {
    expect(assess([10, 10, 10, 10, 99], "lower")).toBeNull();
  });
});

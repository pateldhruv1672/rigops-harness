import type { LinkTarget } from "./db.js";

export interface Link {
  target: LinkTarget;
  id: string;
}

const TRAILERS: Record<string, LinkTarget> = {
  "hw-rev": "hw_rev",
  "bench-run": "bench_run",
  calibration: "calibration",
};

/** Reads `Hw-Rev: arm-b2` style trailer lines and closing keywords such as `Fixes #12`. */
export function parseLinks(text: string): Link[] {
  const found = new Map<string, Link>();
  const add = (target: LinkTarget, id: string) => found.set(`${target}:${id}`, { target, id });
  for (const line of text.split(/\r?\n/)) {
    const trailer = /^(hw-rev|bench-run|calibration):\s*(.+?)\s*$/i.exec(line);
    if (trailer) {
      const target = TRAILERS[(trailer[1] as string).toLowerCase()] as LinkTarget;
      for (const id of (trailer[2] as string).split(/[\s,]+/)) {
        if (/^[\w./-]{1,100}$/.test(id)) add(target, id);
      }
    }
    for (const match of line.matchAll(
      /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?):?\s+#(\d{1,9})\b/gi,
    )) {
      add("issue", match[1] as string);
    }
  }
  return [...found.values()];
}

export interface Block {
  by: "hardware" | "tooling";
  reason: string;
}

/** A `blocked:hardware` label, or a `Blocked-by: hardware - reason` line, which wins. */
export function parseBlock(labels: string[], body: string): Block | null {
  const line = /^blocked-by:\s*(hardware|tooling)\b[\s:–—-]*(.*)$/im.exec(body);
  if (line) {
    const by = (line[1] as string).toLowerCase() as Block["by"];
    return { by, reason: (line[2] as string).trim() || `Waiting on ${by}` };
  }
  for (const by of ["hardware", "tooling"] as const) {
    if (labels.some((l) => l.toLowerCase().replace(/\s/g, "") === `blocked:${by}`)) {
      return { by, reason: `Labelled as blocked by ${by}` };
    }
  }
  return null;
}

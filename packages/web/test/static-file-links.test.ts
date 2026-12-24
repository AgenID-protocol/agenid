import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Schemas are static files, not app routes. next/link prefetches its target as
 * a React Server Component, so a <Link> to one requests `<file>?_rsc=…` and
 * logs a 404 on every page view. A plain <a> does not.
 */
const ROOT = join(__dirname, "..");
const sources = ["app", "components"].flatMap((dir) =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => join(dir, f)),
);

describe("links to static files", () => {
  it("never go through next/link", () => {
    expect(sources.length).toBeGreaterThan(20);
    const offenders = sources.filter((f) => /<Link\b[^>]*href=["'{`]+\/schemas\//.test(readFileSync(join(ROOT, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});

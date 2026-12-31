import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * Image accessibility guard (image SEO pass, 2026-12-31).
 *
 * Every <img> must carry an alt attribute (alt="" for decorative images), and every
 * <svg> must either be hidden from assistive tech (aria-hidden) or be named
 * (role="img" with aria-label/<title>, or role="group" with aria-label).
 * This is a source check; the badge SVG route builds its markup in a template string
 * and is covered by badge-svg.test.ts.
 */
const WEB = process.cwd();
const ROOTS = ["app", "components", "lib"];

function files(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...files(full));
    else if (/\.tsx$/.test(e.name)) out.push(full);
  }
  return out;
}

/** Opening tags named `tag`, up to the closing `>` (attribute values may contain `>` in `=>`). */
function openTags(src: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}(?=[\\s/>])`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    let depth = 0;
    let i = m.index;
    for (; i < src.length; i++) {
      const c = src[i];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    out.push(src.slice(m.index, i + 1));
  }
  return out;
}

/** Comments may mention `<img>`; only code is checked. */
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const all = ROOTS.flatMap((r) => files(path.join(WEB, r)));

describe("image alt text", () => {
  it("every <img> and next/image <Image> has an alt attribute", () => {
    const bad: string[] = [];
    for (const f of all) {
      const src = code(fs.readFileSync(f, "utf-8"));
      for (const tag of [...openTags(src, "img"), ...openTags(src, "Image")]) {
        if (!/\balt=/.test(tag)) bad.push(`${path.relative(WEB, f)}: ${tag.slice(0, 80)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("every inline <svg> is hidden or named", () => {
    const bad: string[] = [];
    for (const f of all) {
      const src = code(fs.readFileSync(f, "utf-8"));
      for (const tag of openTags(src, "svg")) {
        if (!/aria-hidden|aria-label|aria-labelledby/.test(tag)) bad.push(`${path.relative(WEB, f)}: ${tag.slice(0, 80)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

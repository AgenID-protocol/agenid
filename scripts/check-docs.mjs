#!/usr/bin/env node
/**
 * Documentation consistency check.
 *
 * Documentation is testable output. This asserts the claims in the repository's
 * five core documents against the repository and, with --live, against production.
 * It exists because the previous documentation pass shipped six claims that a
 * senior engineer could have disproved in five minutes — a fabricated response
 * shape, a status code that does not exist, a request body for the wrong endpoint,
 * and an error-code table that conflated three separate namespaces.
 *
 *   node scripts/check-docs.mjs          # offline checks
 *   node scripts/check-docs.mjs --live   # also verify every endpoint claim against production
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const LIVE = process.argv.includes("--live");
const BASE = "https://www.agenid.com";

const DOCS = [
  "README.md",
  "PROJECT_STATE.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "CHANGELOG.md",
  "docs/architecture.md",
  "docs/trust-model.md",
  "docs/threat-model.md",
  "docs/api.md",
  "docs/revocation-propagation.md",
  "docs/ECOSYSTEM-LOGO-REGISTRY.md",
  "docs/brand-compliance-audit.md",
];

const failures = [];
const checks = [];
const fail = (what, detail) => failures.push(`${what}: ${detail}`);
const pass = (what) => checks.push(what);

// ---------------------------------------------------------------------------
// 1. Every relative markdown link resolves to a real path.
// ---------------------------------------------------------------------------
let links = 0;
for (const doc of DOCS) {
  const file = join(ROOT, doc);
  if (!existsSync(file)) { fail("missing document", doc); continue; }
  const src = readFileSync(file, "utf-8");
  for (const m of src.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = m[1];
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    const [path] = target.split("#");
    if (!path) continue;
    links++;
    if (!existsSync(resolve(ROOT, dirname(doc), path))) fail("broken link", `${doc} -> ${target}`);
  }
}
pass(`${links} relative links resolve`);

// ---------------------------------------------------------------------------
// 2. Package names claimed in the README match the workspace.
// ---------------------------------------------------------------------------
const pkgDirs = readdirSync(join(ROOT, "packages"));
const realPkgs = pkgDirs.map((d) => JSON.parse(readFileSync(join(ROOT, "packages", d, "package.json"), "utf-8")).name);
const readme = readFileSync(join(ROOT, "README.md"), "utf-8");
for (const name of realPkgs) if (!readme.includes(name)) fail("README omits a package", name);
for (const m of readme.matchAll(/`(@agenid\/[a-z-]+)`/g)) {
  if (!realPkgs.includes(m[1]) && !/adapter-/.test(m[1])) fail("README names a package that does not exist", m[1]);
}
pass(`${realPkgs.length} packages match README (${realPkgs.join(", ")})`);

// ---------------------------------------------------------------------------
// 3. Hosts that must never appear in documentation as live.
// ---------------------------------------------------------------------------
// These hostnames are forbidden outright, with no negation escape hatch, matching
// `packages/web/test/public-surface.test.ts`. Two of them actually reached the live
// site. A checker laxer than the repository's own guard is worse than no checker,
// so documents describe these hostnames rather than writing them out.
// CHANGELOG.md and SECURITY.md are historical records and are excluded, exactly as
// they are from the repository test's PUBLIC_FILES.
const HOST_SCANNED = DOCS.filter((d) => !["CHANGELOG.md", "SECURITY.md"].includes(d));
for (const doc of HOST_SCANNED) {
  const src = readFileSync(join(ROOT, doc), "utf-8");
  for (const [i, line] of src.split("\n").entries()) {
    for (const host of ["agenid.org", "agenid.ai", "api.agenid.com"]) {
      if (line.includes(host)) fail("forbidden host", `${doc}:${i + 1} ${host}`);
    }
  }
}
pass(`no forbidden host in ${HOST_SCANNED.length} scanned documents`);

// ---------------------------------------------------------------------------
// 4. Banned overclaim vocabulary.
// ---------------------------------------------------------------------------
// "not trusted by verifiers" is the opposite of the marketing claim "trusted by
// Fortune 500", so the negated form is explicitly allowed. Same for "never".
const BANNED = [/\bproduction[- ]ready\b/i, /\bgenerally available\b/i, /\benterprise[- ]grade\b/i, /\bSOC ?2\b/, /\bISO ?27001\b/, /(?<!\b(?:not|never|no one is|nobody is) )\btrusted by\b/i, /\bfully (secure|compliant|automated)\b/i, /\b100% (private|secure)\b/i, /\bguaranteed\b/i, /\bbank[- ]grade\b/i];
for (const doc of DOCS) {
  const src = readFileSync(join(ROOT, doc), "utf-8");
  for (const [i, line] of src.split("\n").entries()) {
    if (/never (use|write)|banned|do not use|avoid/i.test(line)) continue;
    for (const re of BANNED) if (re.test(line)) fail("overclaim vocabulary", `${doc}:${i + 1} ${line.trim().slice(0, 90)}`);
  }
}
pass("no overclaim vocabulary");

// ---------------------------------------------------------------------------
// 5. Verification levels documented match the enum that can actually be issued.
// ---------------------------------------------------------------------------
const schemas = readFileSync(join(ROOT, "packages/core/src/schemas.ts"), "utf-8");
const enumBlock = schemas.slice(schemas.indexOf("export const VerificationLevel"), schemas.indexOf("export type VerificationLevel"));
const issuable = [...enumBlock.matchAll(/"(L\d_[A-Z_]+)"/g)].map((m) => m[1]);
if (issuable.includes("L5_CONTINUOUSLY_MONITORED")) fail("L5 is issuable", "it must stay out of the VerificationLevel enum");
for (const doc of ["docs/trust-model.md", "PROJECT_STATE.md"]) {
  const src = readFileSync(join(ROOT, doc), "utf-8");
  if (src.includes("L5") && !/reserved/i.test(src)) fail("L5 mentioned without 'reserved'", doc);
}
pass(`${issuable.length} issuable levels; L5 correctly absent from the enum`);

// ---------------------------------------------------------------------------
// 6. Live endpoint claims (--live).
// ---------------------------------------------------------------------------
// Each entry is a claim this documentation makes. If production disagrees,
// the documentation is the defect.
/** Percent-encode every character — how a client double-encodes an identifier. */
const enc1 = (v) => [...v].map((c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`).join("");
const enc2 = (v) => enc1(enc1(v));
const enc3 = (v) => enc1(enc2(v));

const CLAIMS = [
  ["GET", "/api/v1/openapi.json", 200, "OpenAPI document is served"],
  ["GET", "/badge.js", 200, "live badge embed"],
  ["GET", "/badge/agenid:01JZZZZZZZZZZZZZZZZZZZZZZZ/shield.svg", 200, "unknown badge renders rather than erroring"],
  ["GET", "/a/agenid:01JZZZZZZZZZZZZZZZZZZZZZZZ", 200, "unknown identifier renders a neutral HTML card"],
  ["GET", "/api/resolve/agenid:01JZZZZZZZZZZZZZZZZZZZZZZZ", 404, "unknown identifier is agent_not_found in JSON"],
  // The registry half of two-path key discovery. A bare 404 would pass here both when the
  // route is deployed and when it does not exist at all, so these assert the error CODE:
  // key_not_found can only come from a route that ran.
  ["GET", "/v1/keys/01JZZZZZZZZZZZZZZZZZZZZZZZ", 404, "key discovery is deployed; unknown key is key_not_found", "key_not_found"],
  ["GET", "/v1/keys?key_id=agenid%3Akey%3A01JZZZZZZZZZZZZZZZZZZZZZZZ", 404, "the query form resolves through the same route", "key_not_found"],
  ["GET", "/v1/keys/not-a-ulid", 400, "a malformed key reference is invalid_key_id", "invalid_key_id"],
  ["GET", "/v1/keys/01JZZZZZZZZZZZZZZZZZZZZZZZ%23z1", 400, "a URI fragment is rejected, never truncated", "invalid_key_id"],
  ["GET", "/v1/keys", 400, "the collection form requires key_id", "invalid_key_id"],

  // ---- R-1: the raw-request-target rule, asserted where it actually failed ----------
  // On 2026-09-15 `/v1/keys/<ULID encoded twice>` returned 200 HERE while the identical
  // code returned 400 under a local `next start`, because Vercel decodes the path once
  // before Next decodes the dynamic segment again. A status alone cannot distinguish the
  // rule that fixed it from some other rule that happens to refuse the same target, so
  // these assert the REASON. If this specific protection is ever removed, this is what
  // goes red — and it goes red against production, not against a local build.
  ["GET", `/v1/keys/${enc2("01JZZZZZZZZZZZZZZZZZZZZZZZ")}`, 400, "a twice-encoded key ULID does not resolve", "invalid_key_id", /literal wire form/],
  ["GET", `/v1/keys/${enc3("01JZZZZZZZZZZZZZZZZZZZZZZZ")}`, 400, "a three-times-encoded key ULID does not resolve", "invalid_key_id", /literal wire form/],
  ["GET", "/v1/keys/agenid%253Akey%253A01JZZZZZZZZZZZZZZZZZZZZZZZ", 400, "a double-encoded logical form does not resolve on the path", "invalid_key_id", /literal wire form/],
  ["GET", "/v1/keys/agenid%25253Akey%25253A01JZZZZZZZZZZZZZZZZZZZZZZZ", 400, "nor a triple-encoded one", "invalid_key_id", /literal wire form/],
  ["GET", "/v1/keys/01JZZZZZZZZZZZZZZZZZZZZZZZ%2523z1", 400, "a double-encoded fragment marker does not resolve", "invalid_key_id", /literal wire form/],
  ["GET", "/v1/keys?key_id=agenid%253Akey%253A01JZZZZZZZZZZZZZZZZZZZZZZZ", 400, "the query form decodes exactly once", "invalid_key_id", /more than once/],
  ["GET", "/v1/keys?key_id=agenid%3Akey%3A01JZZZZZZZZZZZZZZZZZZZZZZZ&key_id=agenid%3Akey%3A01JZZZZZZZZZZZZZZZZZZZZZZZ", 400, "a repeated key_id is ambiguous and refused", "invalid_key_id", /exactly once/],
  ["GET", "/v1/keys/agenid:key:01JZZZZZZZZZZZZZZZZZZZZZZZ", 400, "the logical form is refused in path position", "invalid_key_id", /wire form/],
  ["GET", "/.well-known/agenid/authorities.json", 404, "no root key, so no authorities document"],
  ["POST", "/v1/agents/agenid:01JZZZZZZZZZZZZZZZZZZZZZZZ/assertions", 404, "assertion write path is NOT deployed"],
  ["POST", "/api/v1/agents", 400, "registration validates and rejects an empty body"],
  ["POST", "/api/v1/verify", 400, "stateless verify rejects an empty body"],
  ["POST", "/api/verify-dns", 400, "the one TXT-check route rejects an empty body"],
  ["POST", "/api/domain/status", 400, "domain status rejects an empty body"],
  ["POST", "/api/dns/verify", 404, "the duplicate TXT-check route is gone, not merely undocumented"],
  ["POST", "/api/dns/detect", 404, "provider detection is folded into /api/domain/status"],
  ["POST", "/api/dns/auto-add", 404, "AgenID holds no DNS write credential — this route is deleted, not unconfigured"],
  ["POST", "/api/retell/declare", 400, "retell declare rejects an empty body"],
  // The credential-forwarding relay. This checker sends neither Origin nor
  // Sec-Fetch-Site, which is exactly the headerless caller the gate must refuse — and
  // it must refuse with the gate's own code, before the (empty) body is even read.
  ["POST", "/api/retell/agents", 403, "the Retell relay refuses a request that is not same-origin", "cross_origin_refused"],
  // Agent revocation. An empty body must fail schema validation with the route's own
  // code — which can only come from a deployed route that ran, not from a 404 or a
  // framework error — and an unknown agent with a well-formed but unsigned body is never
  // reached: schema validation runs first and nothing is looked up.
  ["POST", "/api/v1/agents/agenid:01JZZZZZZZZZZZZZZZZZZZZZZZ/proof", 400, "proof renewal is deployed and validates before any lookup", "invalid_proof"],
  ["POST", "/api/v1/agents/agenid:01JZZZZZZZZZZZZZZZZZZZZZZZ/revocation", 400, "agent revocation is deployed and validates before any lookup", "invalid_revocation"],
];

if (LIVE) {
  for (const [method, path, expect, why, expectError, expectMessage] of CLAIMS) {
    const init = method === "POST" ? { method, headers: { "content-type": "application/json" }, body: "{}" } : {};
    let status, body;
    try {
      const r = await fetch(BASE + path, { ...init, signal: AbortSignal.timeout(20000) });
      status = r.status;
      body = expectError || expectMessage ? await r.text() : null;
    } catch (e) {
      fail("unreachable", `${method} ${path} (${e.message})`);
      continue;
    }
    if (status !== expect) fail("production contradicts documentation", `${method} ${path} expected ${expect} (${why}) got ${status}`);
    // A status code alone cannot distinguish "the documented behaviour" from "no such
    // route". Where the documentation names an error code, assert the code.
    if (expectError) {
      let got;
      try { got = JSON.parse(body).error; } catch { got = `<non-JSON: ${String(body).slice(0, 40)}>`; }
      if (got !== expectError) fail("production contradicts documentation", `${method} ${path} expected error ${expectError} (${why}) got ${got}`);
    }
    // An error CODE is still not the reason. Where a claim is about WHY a target is
    // refused — and R-1's whole point is that two different rules can produce the same
    // code for the same target — the reason itself is what gets asserted.
    if (expectMessage) {
      let msg;
      try { msg = JSON.parse(body).message ?? ""; } catch { msg = String(body).slice(0, 80); }
      if (!expectMessage.test(msg)) fail("production contradicts documentation", `${method} ${path} expected reason ${expectMessage} (${why}) got ${JSON.stringify(msg).slice(0, 120)}`);
    }
  }
  pass(`${CLAIMS.length} documented endpoint claims verified against production`);

  // OpenAPI version and paths must match what docs/api.md states.
  try {
    const oa = await (await fetch(BASE + "/api/v1/openapi.json", { signal: AbortSignal.timeout(20000) })).json();
    const api = readFileSync(join(ROOT, "docs/api.md"), "utf-8");
    if (!api.includes(`OpenAPI ${oa.openapi}`)) fail("OpenAPI version mismatch", `live is ${oa.openapi}; docs/api.md does not say so`);
    for (const p of Object.keys(oa.paths)) if (!api.includes(p)) fail("OpenAPI path undocumented", p);
    const n = Object.keys(oa.paths).length;
    // This assertion used to require docs/api.md to STATE THE COVERAGE GAP, which
    // meant it would have passed only while the gap existed and quietly become a
    // no-op the moment the gap was closed. It now requires the document to state
    // the live path count, so it keeps biting after the work is done.
    if (!api.includes(`all ${n} deployed paths`)) {
      fail("OpenAPI coverage claim", `live document has ${n} paths; docs/api.md does not say "all ${n} deployed paths"`);
    }
    pass(`OpenAPI ${oa.openapi}, ${n} paths, all documented`);
  } catch (e) {
    fail("OpenAPI check failed", e.message);
  }
}

// ---------------------------------------------------------------------------
// 7. No document or environment template presents a DNS provider write credential.
// ---------------------------------------------------------------------------
// AgenID holds no write access to an operator's DNS zone, and `POST /api/dns/auto-add`
// — which did — is deleted rather than left unconfigured. `dns-surface.test.ts` already
// forbids any SOURCE file under packages/web from reading these variables, but it
// explicitly excludes tests and never looked at documentation, which is exactly where
// the claim survived: CONTRIBUTING.md listed all three as configurable and
// packages/web/.env.example carried a fifteen-line block explaining how to set them,
// for a route that no longer exists. A reader following either would have provisioned
// the one credential this product's whole argument is against.
//
// Allowlist, not a negation heuristic: two documents are the historical record of the
// deletion and one file is the guard itself.
const CRED_ALLOWED = new Set([
  "docs/api.md",
  "CHANGELOG.md",
  "packages/web/test/dns-surface.test.ts",
  "scripts/check-docs.mjs",
]);
const CRED_NAMES = /CLOUDFLARE_API_TOKEN|GODADDY_API_KEY|GODADDY_API_SECRET/;
const TEXTY = /\.(md|mjs|js|cjs|ts|tsx|json|ya?ml|txt|example)$/;
/**
 * The files IN THE REPOSITORY, as git sees them. Enumerating from `git ls-files`
 * rather than walking the directory keeps ignored local artifacts — build output, a
 * scratch folder, an agent's delivered report — out of a check about repository
 * content. A hand-rolled directory walk would re-implement .gitignore badly and fail
 * on a developer's machine for reasons CI could never reproduce.
 */
function repoTextFiles() {
  try {
    const listed = execFileSync("git", ["-C", ROOT, "ls-files", "-z"], { encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 });
    return listed.split("\0").filter((f) => f && TEXTY.test(f));
  } catch {
    fail("cannot enumerate repository files", "git ls-files failed; this check needs a git work tree");
    return [];
  }
}
let credScanned = 0;
for (const rel of repoTextFiles()) {
  if (CRED_ALLOWED.has(rel)) continue;
  credScanned++;
  const src = readFileSync(join(ROOT, rel), "utf-8");
  for (const [i, line] of src.split("\n").entries()) {
    if (CRED_NAMES.test(line)) fail("DNS provider write credential presented as configurable", `${rel}:${i + 1}`);
  }
}
pass(`no DNS provider write credential in ${credScanned} scanned files`);

// ---------------------------------------------------------------------------
// 8. Every package declared for npm publication is actually publishable.
// ---------------------------------------------------------------------------
// A manifest that names a file it does not ship is a claim like any other. All three
// of these declared `files: ["dist", "README.md"]`; two had no README.md, none had a
// LICENSE (npm only picks one up from the PACKAGE directory, never the repo root), and
// two lacked `publishConfig.access`, which makes `npm publish` fail or publish private.
//
// @agenid/api is deliberately absent: it carries publish metadata but appears in no
// publication plan, and whether it ships is an open decision, not a defect to assert.
const PUBLISHABLE = ["core", "cli", "mcp-server"];
for (const dir of PUBLISHABLE) {
  const base = join(ROOT, "packages", dir);
  const pkg = JSON.parse(readFileSync(join(base, "package.json"), "utf-8"));
  if (pkg.private) fail("declared publishable but marked private", pkg.name);
  if (pkg.publishConfig?.access !== "public") {
    fail("scoped package without publishConfig.access", `${pkg.name} — npm publish defaults to restricted`);
  }
  if (!existsSync(join(base, "LICENSE"))) {
    fail("no LICENSE in the package directory", `${pkg.name} — the root LICENSE is not included in the tarball`);
  }
  for (const f of pkg.files ?? []) {
    if (!existsSync(join(base, f))) fail("manifest declares a file it does not ship", `${pkg.name} -> ${f}`);
  }
}
pass(`${PUBLISHABLE.length} publishable packages ship a LICENSE, a README and every declared file`);

// ---------------------------------------------------------------------------
// 9. Hand-mirrored copies are byte-identical to their source.
// ---------------------------------------------------------------------------
// The site renders the operator guide and the eight partner briefs from copies under
// packages/web/content/, because Next cannot read outside its own package at build
// time. The repository copy under docs/ is the source. These pairs were kept in step
// by hand — `1a52a2c` edited both onboarding twins separately — and nothing compared
// them, so a fix to one could silently miss the page people actually read.
//
// The pairing is checked in both directions: a brief added to one directory and not
// the other is drift too, not merely a pair that happens to differ.
//
// The npm-shipped LICENSE copies are included for the same reason: npm only packs a
// LICENSE from the package directory, so each is a copy of the root file.
const MIRRORS = [
  ["docs/OPERATOR_ONBOARDING.md", "packages/web/content/onboarding.md"],
  ...PUBLISHABLE.map((d) => ["LICENSE", `packages/${d}/LICENSE`]),
];
const PARTNER_SRC = "docs/partners";
const PARTNER_DST = "packages/web/content/partners";
const srcBriefs = readdirSync(join(ROOT, PARTNER_SRC)).filter((f) => f.endsWith(".md")).sort();
const dstBriefs = readdirSync(join(ROOT, PARTNER_DST)).filter((f) => f.endsWith(".md")).sort();
for (const f of srcBriefs) {
  if (dstBriefs.includes(f)) MIRRORS.push([`${PARTNER_SRC}/${f}`, `${PARTNER_DST}/${f}`]);
  else fail("partner brief not mirrored to the site", `${PARTNER_SRC}/${f} has no copy in ${PARTNER_DST}`);
}
for (const f of dstBriefs) {
  if (!srcBriefs.includes(f)) fail("site partner brief has no repository source", `${PARTNER_DST}/${f}`);
}
for (const [src, dst] of MIRRORS) {
  const a = join(ROOT, src);
  const b = join(ROOT, dst);
  if (!existsSync(a) || !existsSync(b)) { fail("mirror missing", `${src} <-> ${dst}`); continue; }
  if (!readFileSync(a).equals(readFileSync(b))) {
    fail("mirrored copy has drifted", `${dst} differs from its source ${src} — edit the source and copy it across`);
  }
}
pass(`${MIRRORS.length} hand-mirrored copies byte-identical to their source`);

// ---------------------------------------------------------------------------
console.log(checks.map((c) => `  ok  ${c}`).join("\n"));
if (failures.length) {
  console.error(`\n${failures.length} documentation failure(s):`);
  for (const f of failures) console.error(`  FAIL  ${f}`);
  process.exit(1);
}
console.log(`\nDocumentation consistent${LIVE ? " with production" : " (offline checks only; re-run with --live)"}.`);

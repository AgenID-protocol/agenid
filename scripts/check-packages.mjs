#!/usr/bin/env node
/**
 * Installs the publishable packages the way a stranger would, and uses them.
 *
 * Every other test runs inside the workspace, where pnpm links packages together and a
 * broken manifest still works. That hid a real defect: the release workflow ran
 * `npm publish` on a package directory, which ships `"@agenid/core": "workspace:*"`
 * verbatim, and npm refuses to install that (EUNSUPPORTEDPROTOCOL). A version cannot be
 * reused once published, so this has to be found before release, not after.
 *
 *   pnpm -r build && node scripts/check-packages.mjs [--out <dir>]
 *
 * --out keeps the tested tarballs. The release workflow publishes those exact files.
 * Needs network for third-party dependencies; contacts no AgenID host.
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

const ROOT = resolve(import.meta.dirname, "..");
const PACKAGES = ["core", "cli", "mcp-server"];
const outArg = process.argv.indexOf("--out");
const work = mkdtempSync(join(tmpdir(), "agenid-packages-"));
const out = outArg > 0 ? resolve(process.argv[outArg + 1]) : join(work, "tarballs");
const app = join(work, "app");
mkdirSync(out, { recursive: true });
mkdirSync(app);
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "inherit"] });
const ok = (what) => console.log(`  ok  ${what}`);

const tarballs = {};
let child, registry;
try {
  const versions = {};
  for (const dir of PACKAGES) {
    const src = join(ROOT, "packages", dir);
    const { name, version } = JSON.parse(readFileSync(join(src, "package.json"), "utf-8"));
    versions[name] = version;
    // pnpm, never npm: only pnpm rewrites `workspace:` ranges to real versions.
    run("pnpm", ["pack", "--pack-destination", out], src);
    const tgz = join(out, `${name.replace("@", "").replace("/", "-")}-${version}.tgz`);
    assert.ok(existsSync(tgz), `${tgz} was not produced`);
    tarballs[name] = tgz;
    const files = run("tar", ["tzf", tgz]).split("\n");
    for (const f of ["LICENSE", "README.md", "dist/index.js"]) assert.ok(files.includes(`package/${f}`), `${name} ships no ${f}`);
    const manifest = run("tar", ["xzOf", tgz, "package/package.json"]);
    assert.ok(!manifest.includes("workspace:"), `${name} ships a workspace: range, which npm cannot install`);
    const core = JSON.parse(manifest).dependencies["@agenid/core"];
    if (core) assert.equal(core, versions["@agenid/core"], `${name} pins a different @agenid/core`);
  }
  ok("tarballs carry LICENSE, README, build output and installable dependency ranges");

  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "stranger", private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", ...Object.values(tarballs)], app);
  ok("npm installs all three into an empty project");

  // The README's own example, so the first thing a reader copies is known to work.
  const example = readFileSync(join(app, "node_modules/@agenid/core/README.md"), "utf-8").match(/```js\n([\s\S]*?)```/)?.[1];
  assert.ok(example, "@agenid/core README has no js example");
  writeFileSync(join(app, "core.mjs"), `import assert from "node:assert/strict";
${example}
assert.equal(result.ok, true);
const tampered = { ...manifest, identity: { ...manifest.identity, name: "Someone Else" } };
assert.equal(verifyManifestProof(proof, tampered, keyDocument, { now: now.toISOString() }).ok, false);
`);
  run("node", ["core.mjs"], app);
  ok("@agenid/core README example runs: signs a manifest, verifies it, and rejects a tampered copy");

  assert.match(run(join(app, "node_modules/.bin/agenid"), ["dns-token"], app), /agenid-site-verification=/);
  ok("@agenid/cli runs from its installed command");

  // A stub resolver: one good envelope, one 200 that is not an envelope, otherwise 404.
  const GOOD = "agenid:01J8Z3K3F2QZ9X6V7R4T8N2W5Y";
  const JUNK = "agenid:01JZZZZZZZZZZZZZZZZZZZZZZZ";
  registry = createServer((req, res) => {
    const id = decodeURIComponent(req.url.split("/").pop());
    if (id === JUNK) return res.end("<html>hello</html>");
    res.statusCode = id === GOOD ? 200 : 404;
    res.end(JSON.stringify(id === GOOD
      ? { agent_id: GOOD, status: "REVOKED", verification: { level: "L1_REGISTERED" }, operator_key: { document: null } }
      : { error: "agent_not_found" }));
  });
  await new Promise((done) => registry.listen(0, "127.0.0.1", done));

  child = spawn(join(app, "node_modules/.bin/agenid-mcp"), [], {
    cwd: app, stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, AGENID_API_BASE_URL: `http://127.0.0.1:${registry.address().port}` },
  });
  const pending = new Map();
  let buffer = "", nextId = 1;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let nl; (nl = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(nl + 1)) {
      const msg = JSON.parse(buffer.slice(0, nl));
      pending.get(msg.id)?.(msg);
    }
  });
  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const rpc = (method, params) => new Promise((done, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`no answer to ${method} within 20s`)), 20_000);
    pending.set(id, (msg) => { clearTimeout(timer); msg.error ? reject(new Error(msg.error.message)) : done(msg.result); });
    send({ id, method, params });
  });
  const call = async (name, args) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { isError: r.isError === true, ...JSON.parse(r.content[0].text) };
  };

  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "0" } });
  assert.equal(init.serverInfo.version, versions["@agenid/mcp-server"]);
  send({ method: "notifications/initialized" });
  const { tools } = await rpc("tools/list", {});
  assert.deepEqual(tools.map((t) => t.name).sort(), ["generate_keypair", "resolve_agent_identity", "verify_agent_manifest"]);
  const good = await call("resolve_agent_identity", { agenid: GOOD });
  assert.deepEqual([good.isError, good.ok, good.status], [false, true, "REVOKED"]);
  const junk = await call("resolve_agent_identity", { agenid: JUNK });
  assert.deepEqual([junk.isError, junk.ok, junk.level], [true, false, undefined]);
  assert.equal((await call("resolve_agent_identity", { agenid: "agenid:nope" })).error, "agent_not_found");
  const keys = await call("generate_keypair", { domain: "example.com" });
  assert.equal(keys.ok, true);
  const bad = await call("verify_agent_manifest", { payload: { a: 1 }, signature: "0".repeat(128), publicKey: keys.public_key_hex });
  assert.equal(bad.valid, false);
  ok("@agenid/mcp-server starts from its installed command and all three tools answer");

  console.log(`\nInstallable: ${Object.entries(versions).map(([n, v]) => `${n}@${v}`).join(", ")}`);
} finally {
  child?.kill();
  registry?.close();
  rmSync(work, { recursive: true, force: true });
}

/**
 * Proof renewal through the real web route, the real registration path and a MemoryStore,
 * signed by the browser signer. The rule-by-rule negatives are in
 * packages/api/tests/renewal.test.ts; this file covers what only the web side has: the
 * route, the browser signer, the check it makes before signing, and the key files.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { MemoryStore, buildEnvelope } from "@agenid/api";
import { verifyManifestProof, MANIFEST_PROOF_SCHEMA_ID } from "@agenid/core";
import {
  checkRenewable,
  generateKeyPair,
  hexEncode,
  keyPairFromPrivateHex,
  signAgent,
  signAgentFleet,
  signAgentRevocation,
  signProofRenewal,
  type ClientKeyPair,
  type RenewableRecord,
} from "../lib/client-crypto";
import { buildKeyFile } from "../lib/key-file";
import { fleetKeyFile } from "../lib/retell-fleet";
import { parseKeyFile } from "../components/DirectoryConsent";
import { __resetMemoryLimiter } from "../lib/rate-limit";
import { presentEnvelopeTrust } from "../lib/trust-presentation";
import { registerAgent } from "../lib/register";
import { revokeAgent } from "../lib/revoke";

let store = new MemoryStore();
vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return { ...actual, API_URL: undefined, SITE_URL: "https://www.agenid.com", getStore: () => store };
});

const INPUT = {
  operator: "Acme Health, Inc.",
  operatorDomain: "acmehealth.com",
  purposeSummary: "Books and reschedules patient appointments — crème & <b>",
  contact: "ops@acmehealth.com",
  disclosesToUser: false,
  humanEscalation: false,
};
const DAY = 86_400_000;

interface Registered {
  keyPair: ClientKeyPair;
  agentId: string;
  keyId: string;
}

/** An agent whose 90-day proof ran out ten days ago. */
async function expired(): Promise<Registered> {
  const keyPair = generateKeyPair();
  const then = new Date(Date.now() - 100 * DAY);
  vi.useFakeTimers({ toFake: ["Date"], now: then });
  const s = await signAgent(keyPair, "Front desk", INPUT);
  const r = await registerAgent({ manifest: s.manifest, proof: s.proof, key_document: s.keyDocument });
  vi.useRealTimers();
  if (!r.ok) throw new Error(`fixture registration failed: ${r.error}`);
  return { keyPair, agentId: s.agentId, keyId: s.keyId };
}

const envelope = async (id: string) => buildEnvelope(store, (await store.getAgent(id))!, new Date().toISOString());
const record = async (id: string) => JSON.parse(JSON.stringify(await envelope(id))) as RenewableRecord;

async function post(agentId: string, body: unknown) {
  const { POST } = await import("../app/api/v1/agents/[agenid]/proof/route");
  const res = await POST(
    new Request(`https://www.agenid.com/api/v1/agents/${agentId}/proof`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ agenid: agentId }) },
  );
  return { res, json: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  __resetMemoryLimiter();
  store = new MemoryStore();
});

describe("renewing through the web route", () => {
  it("an expired agent renders as declared again, at the same level", async () => {
    const a = await expired();
    const before = presentEnvelopeTrust(await envelope(a.agentId));
    expect(before.tone).toBe("alert");

    const proof = await signProofRenewal(a.keyPair, a.agentId, a.keyId, await record(a.agentId));
    const { res, json } = await post(a.agentId, proof);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(json.expires_at).toBe(proof.expires_at);

    const env = await envelope(a.agentId);
    expect(env.proof_check.ok).toBe(true);
    expect(env.verification.level).toBe("L1_REGISTERED");
    expect(presentEnvelopeTrust(env).verified).toBe(false);
    expect(presentEnvelopeTrust(env).tone).toBe("declared");
  });

  it("answers 400 to a body that is not JSON and never echoes what it was sent", async () => {
    const a = await expired();
    expect((await post(a.agentId, "{")).json.error).toBe("invalid_json");
    const { res, json } = await post(a.agentId, { injected: "<script>alert(1)</script>" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(json)).not.toContain("<script>");
  });

  it("answers preflight", async () => {
    const { OPTIONS } = await import("../app/api/v1/agents/[agenid]/proof/route");
    const res = await OPTIONS();
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
  });
});

describe("the browser signer", () => {
  it("produces a proof @agenid/core accepts, lasting 90 days", async () => {
    const a = await expired();
    const rec = await record(a.agentId);
    const now = new Date();
    const proof = await signProofRenewal(a.keyPair, a.agentId, a.keyId, rec, now);
    expect(proof.$schema).toBe(MANIFEST_PROOF_SCHEMA_ID);
    expect(Date.parse(String(proof.expires_at)) - now.getTime()).toBe(90 * DAY);
    expect(verifyManifestProof(proof, rec.manifest, await store.getKey(a.keyId), { now: now.toISOString() }).ok).toBe(true);
  });

  it("refuses to sign a manifest the operator did not sign before", async () => {
    const a = await expired();
    const rec = await record(a.agentId);
    const altered = { ...rec, manifest: { ...rec.manifest, identity: { name: "Changed by the registry" } } };
    expect(await checkRenewable(a.keyPair, a.agentId, a.keyId, altered)).toMatch(/not the one you signed/);
    await expect(signProofRenewal(a.keyPair, a.agentId, a.keyId, altered)).rejects.toThrow(/not the one you signed/);
  });

  it("refuses an altered manifest even when the registry rewrites the proof's digest to match", async () => {
    const a = await expired();
    const rec = await record(a.agentId);
    // A registry that forges both halves cannot forge the operator's signature over them.
    const forger = await signAgent(generateKeyPair(), "Forged", INPUT);
    const manifest = { ...forger.manifest, agent_id: a.agentId };
    const { sha256, hex, canonicalize } = await import("@agenid/core");
    const value = hex(sha256(new TextEncoder().encode(canonicalize(manifest))));
    const forged = { ...rec, manifest, proof: { ...rec.proof, manifest_digest: { alg: "sha-256", value } } };
    expect(await checkRenewable(a.keyPair, a.agentId, a.keyId, forged)).toMatch(/not signed by the key/);
  });

  it("explains a wrong key file, a different agent, a revoked agent and an unreadable signature", async () => {
    const a = await expired();
    const b = await expired();
    const rec = await record(a.agentId);
    expect(await checkRenewable(b.keyPair, a.agentId, b.keyId, rec)).toMatch(/not the operator key/);
    expect(await checkRenewable(b.keyPair, a.agentId, a.keyId, rec)).toMatch(/not signed by the key/);
    expect(await checkRenewable(a.keyPair, b.agentId, a.keyId, rec)).toMatch(/different agent/);
    expect(await checkRenewable(a.keyPair, a.agentId, a.keyId, { ...rec, proof: { ...rec.proof, signature: "!!" } })).toMatch(/not signed by the key/);
    expect((await revokeAgent(signAgentRevocation(a.keyPair, a.agentId, a.keyId, "agent_retired"))).ok).toBe(true);
    expect(await checkRenewable(a.keyPair, a.agentId, a.keyId, await record(a.agentId))).toMatch(/revoked/);
  });
});

describe("key files", () => {
  it("every agent in a Retell fleet gets a file that /renew can read and sign with", async () => {
    const keyPair = generateKeyPair();
    const fleet = await signAgentFleet(keyPair, [{ agent_id: "r1", agent_name: "One" }, { agent_id: "r2", agent_name: "Two" }], INPUT);
    const entries = parseKeyFile(fleetKeyFile(keyPair, hexEncode(keyPair.privateKey), fleet));
    if (typeof entries === "string") throw new Error(entries);
    for (const [i, b] of fleet.entries()) {
      const parsed = entries[i]!;
      expect(parsed.agent_id).toBe(b.agentId);
      expect(parsed.key_id).toBe(b.keyDocument.key_id);
      // The single-agent file /issue hands out reads the same way.
      expect(parseKeyFile(buildKeyFile(keyPair, b.agentId, b.keyDocument))).toEqual([
        { agent_id: parsed.agent_id, key_id: parsed.key_id, private_key_hex: parsed.private_key_hex },
      ]);
      const rec = { agent_id: b.agentId, status: "ACTIVE", manifest: b.manifest, proof: b.proof };
      expect(await checkRenewable(keyPairFromPrivateHex(parsed.private_key_hex), parsed.agent_id, parsed.key_id, rec)).toBeNull();
    }
  });

  it("both registration flows offer one, because a lost key can be neither renewed nor revoked", () => {
    for (const f of ["components/IssueWizard.tsx", "app/onboarding/retell/page.tsx"]) {
      expect(readFileSync(join(__dirname, "..", f), "utf8"), f).toMatch(/downloadKeyFile\(/);
    }
  });
});

describe("one implementation", () => {
  it("only @agenid/api's renew.ts calls store.renewProof", () => {
    const ROOT = join(__dirname, "..", "..");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        if (["node_modules", "dist", ".next", "test", "tests"].includes(f)) continue;
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mjs|js)$/.test(f)) files.push(p);
      }
    };
    for (const pkg of ["web", "api", "cli", "mcp-server", "core"]) walk(join(ROOT, pkg));
    const callers = files.filter((f) => /\.renewProof\(/.test(readFileSync(f, "utf8"))).map((f) => relative(ROOT, f));
    expect(callers).toEqual(["api/src/renew.ts"]);
  });
});

/**
 * Fastify registry: POST /v1/agents/:agent_id/proof, signed with core's signManifestProof.
 * The rules are the shared renew.ts, also exercised through the deployed web route in
 * packages/web/test/renewal.test.ts. The Postgres function behind SupabaseStore
 * (migration 0008) was exercised on Postgres 16 for the same outcomes, including a
 * rollback when the ledger insert fails.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  generateAgentId,
  generateKeyId,
  generateKeyPair,
  makeKeyDocument,
  signManifestProof,
  signRevocation,
  generateRevocationId,
  REVOCATION_SCHEMA_ID,
  type SigningKey,
} from "@agenid/core";
import { buildApp } from "../src/app.js";
import { MemoryStore, type RenewProofInput } from "../src/store.js";
import { SupabaseStore } from "../src/supabase-store.js";
import { proofDigestHex, renewProofRequest } from "../src/renew.js";

const SIGNED = "2026-09-01T00:00:00Z";
const EXPIRES = "2026-11-30T00:00:00Z";
/** After the first proof expired: the case renewal exists for. */
const NOW = "2026-12-23T12:00:00Z";
const LATER = "2027-03-23T12:00:00Z";

let clock = "2026-09-01T00:00:01Z";
const store = new MemoryStore();
const app = buildApp({ store, now: () => clock });

async function registered() {
  const agentId = generateAgentId();
  const op = generateKeyPair();
  const doc = makeKeyDocument({ keyId: generateKeyId(), publicKey: op.publicKey, role: "operator", controller: agentId, createdAt: SIGNED });
  const key: SigningKey = { privateKey: op.privateKey, document: doc };
  const manifest = {
    manifest_version: "1.0",
    agent_id: agentId,
    identity: { name: "Desk" },
    ownership: { operator: "Acme LLC", operator_domain: "acme.example", contact: "ops@acme.example" },
    purpose: { summary: "Answers the front desk line", channels: ["voice"] },
    disclosure: { is_ai: true, discloses_to_user: false, human_escalation: false },
  };
  const proof = signManifestProof(manifest, key, { createdAt: SIGNED, expiresAt: EXPIRES });
  clock = "2026-09-01T00:00:01Z";
  const r = await app.inject({ method: "POST", url: "/v1/agents", payload: { manifest, proof, key_document: doc } });
  expect(r.statusCode).toBe(201);
  clock = NOW;
  return { agentId, key, manifest, proof };
}
type Fixture = Awaited<ReturnType<typeof registered>>;

const sign = (f: Fixture, createdAt = NOW, expiresAt = LATER) => signManifestProof(f.manifest, f.key, { createdAt, expiresAt });
const post = (agentId: string, payload: unknown) =>
  app.inject({ method: "POST", url: `/v1/agents/${agentId}/proof`, payload: payload as object });
const envelope = async (agentId: string) => (await app.inject({ method: "GET", url: `/v1/agents/${agentId}` })).json();

/** Refused with `error`, and the stored record and ledger are exactly as before. */
async function refused(agentId: string, payload: unknown, status: number, error: string) {
  const before = JSON.stringify([await store.getAgent(agentId), await store.listEvents(agentId)]);
  const r = await post(agentId, payload);
  expect([r.statusCode, r.json().error]).toEqual([status, error]);
  expect(JSON.stringify([await store.getAgent(agentId), await store.listEvents(agentId)])).toBe(before);
}

beforeAll(async () => {
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

describe("POST /v1/agents/:agent_id/proof", () => {
  it("replaces an expired proof, and the envelope verifies again", async () => {
    const f = await registered();
    expect((await envelope(f.agentId)).proof_check).toMatchObject({ ok: false, code: "expired" });

    const next = sign(f);
    const r = await post(f.agentId, next);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ agent_id: f.agentId, expires_at: LATER, previous_expires_at: EXPIRES });

    const env = await envelope(f.agentId);
    expect(env.proof).toEqual(next);
    expect(env.proof_check.ok).toBe(true);
    expect(env.manifest).toEqual(f.manifest);
    expect(env.status).toBe("ACTIVE");
    expect((await app.inject({ method: "GET", url: `/v1/agents/${f.agentId}/proof` })).json()).toEqual(next);

    const events = await store.listEvents(f.agentId);
    expect(events.map((e) => e.type)).toEqual(["key.published", "agent.registered", "proof.renewed"]);
    // References only (spec §13): both digests, neither proof.
    expect(events.at(-1)!.detail_ref).toEqual({ proof_digest: proofDigestHex(next), previous_proof_digest: proofDigestHex(f.proof), expires_at: LATER });
  });

  it("can renew before expiry, and renew again", async () => {
    const f = await registered();
    clock = "2026-10-01T00:00:00Z";
    expect((await post(f.agentId, sign(f, clock, NOW))).statusCode).toBe(200);
    clock = "2026-10-02T00:00:00Z";
    expect((await post(f.agentId, sign(f, clock, LATER))).statusCode).toBe(200);
  });

  it("refuses the same proof, and an earlier one, so nothing public can be replayed", async () => {
    const f = await registered();
    const earlier = sign(f, "2026-12-01T00:00:00Z");
    const next = sign(f);
    expect((await post(f.agentId, next)).statusCode).toBe(200);
    await refused(f.agentId, next, 409, "proof_not_newer");
    await refused(f.agentId, earlier, 409, "proof_not_newer");
  });

  it("refuses a proof over a different manifest", async () => {
    const f = await registered();
    const altered = { ...f.manifest, identity: { name: "Someone else" } };
    await refused(f.agentId, signManifestProof(altered, f.key, { createdAt: NOW, expiresAt: LATER }), 400, "manifest_digest_mismatch");
  });

  it("refuses another agent's key, a key it does not know, and a forged signature", async () => {
    const f = await registered();
    const other = await registered();
    const mine = sign(f);
    await refused(f.agentId, { ...mine, key_id: other.key.document.key_id }, 403, "key_not_operator");
    // A second key claiming to control this agent has no standing: no rotation flow exists.
    const stranger = generateKeyPair();
    const doc = makeKeyDocument({ keyId: generateKeyId(), publicKey: stranger.publicKey, role: "operator", controller: f.agentId, createdAt: SIGNED });
    await refused(f.agentId, signManifestProof(f.manifest, { privateKey: stranger.privateKey, document: doc }, { createdAt: NOW, expiresAt: LATER }), 403, "key_not_operator");
    // Right key_id, wrong private key.
    await refused(f.agentId, signManifestProof(f.manifest, { privateKey: stranger.privateKey, document: f.key.document }, { createdAt: NOW, expiresAt: LATER }), 403, "signature_invalid");
    // Changing the signed expiry breaks the signature.
    await refused(f.agentId, { ...mine, expires_at: "2030-01-01T00:00:00Z" }, 403, "signature_invalid");
  });

  it("refuses a malformed body, a mismatched path, a future clock and an already-expired proof", async () => {
    const f = await registered();
    const other = await registered();
    await refused(f.agentId, { ...sign(f), level: "L4_DEPLOYMENT_VERIFIED" }, 400, "invalid_proof");
    await refused(f.agentId, sign(other), 400, "agent_id_mismatch");
    await refused(f.agentId, sign(f, "2026-12-23T12:05:00Z"), 400, "clock_skew_too_large");
    await refused(f.agentId, sign(f, "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"), 400, "expired");
  });

  it("404s an unknown agent", async () => {
    const f = await registered();
    const ghost = generateAgentId();
    const r = await post(ghost, { ...sign(f), agent_id: ghost });
    expect([r.statusCode, r.json().error]).toEqual([404, "agent_not_found"]);
  });

  it("cannot renew a revoked agent", async () => {
    const f = await registered();
    const rev = signRevocation(
      { $schema: REVOCATION_SCHEMA_ID, revocation_id: generateRevocationId(), revokes: f.agentId, revokes_type: "agent", reason: "agent_retired", revoked_at: NOW, key_id: f.key.document.key_id },
      f.key,
    );
    expect((await app.inject({ method: "POST", url: `/v1/agents/${f.agentId}/revocation`, payload: rev })).statusCode).toBe(200);
    await refused(f.agentId, sign(f), 409, "agent_revoked");
  });

  it("of two renewals checked against the same proof, only the first is recorded", async () => {
    const f = await registered();
    const stale = (await store.getAgent(f.agentId))!;
    expect((await post(f.agentId, sign(f, "2026-12-23T11:59:00Z"))).statusCode).toBe(200);
    // The second request read the record before the first one wrote.
    const racing = Object.create(store) as MemoryStore;
    racing.getAgent = async () => stale;
    const r = await renewProofRequest(sign(f), racing, { now: new Date(NOW) });
    expect(r).toMatchObject({ ok: false, status: 409, error: "proof_changed" });
    expect((await store.listEvents(f.agentId)).filter((e) => e.type === "proof.renewed")).toHaveLength(1);
  });

  it("a revocation that lands first wins", async () => {
    const f = await registered();
    const stale = (await store.getAgent(f.agentId))!;
    await store.putAgent({ ...stale, status: "REVOKED" });
    const racing = Object.create(store) as MemoryStore;
    racing.getAgent = async () => stale;
    expect(await renewProofRequest(sign(f), racing, { now: new Date(NOW) })).toMatchObject({ ok: false, status: 409, error: "agent_revoked" });
  });

  it("a store failure is 503 and nothing is reported as renewed", async () => {
    const f = await registered();
    const failing = Object.create(store) as MemoryStore;
    failing.renewProof = async () => {
      throw new Error("connection refused");
    };
    expect(await renewProofRequest(sign(f), failing, { now: new Date(NOW) })).toMatchObject({ ok: false, status: 503 });
  });
});

describe("SupabaseStore.renewProof", () => {
  const input: RenewProofInput = {
    agent_id: "agenid:x",
    proof: { signature: "new" } as never,
    previous_signature: "old",
    recorded_at: NOW,
    event_id: "evt_1",
    detail_ref: { proof_digest: "d" },
  };
  function withClient(result: { data: unknown; error: unknown }) {
    const calls: Array<[string, unknown]> = [];
    const s = new SupabaseStore({ url: "http://127.0.0.1:1", serviceRoleKey: "test" });
    (s as unknown as { client: unknown }).client = {
      rpc: async (fn: string, args: unknown) => {
        calls.push([fn, args]);
        return result;
      },
    };
    return { s, calls };
  }

  it("is one RPC carrying the compare-and-set token", async () => {
    const { s, calls } = withClient({ data: "renewed", error: null });
    expect(await s.renewProof(input)).toBe("renewed");
    expect(calls).toEqual([
      ["renew_proof", { p_agent_id: "agenid:x", p_proof: input.proof, p_previous_signature: "old", p_recorded_at: NOW, p_event_id: "evt_1", p_detail_ref: { proof_digest: "d" } }],
    ]);
  });

  it("throws on an error and on a result it does not recognize, never reporting success", async () => {
    await expect(withClient({ data: null, error: { message: "function not found" } }).s.renewProof(input)).rejects.toThrow(/function not found/);
    await expect(withClient({ data: null, error: null }).s.renewProof(input)).rejects.toThrow(/unexpected result/);
  });
});

/**
 * Registration is one write (queue #34).
 *
 * A registration stores the agent, its operator key and two ledger events. Written as
 * four separate store calls, a failure after the first left an agent that resolved with
 * no key or no `agent.registered` entry. These tests pin the replacement:
 * `RegistryStore.registerAgent`, which is all-or-nothing in both implementations and is
 * the only way the two registration paths (this registry and the web route) write.
 *
 * The Postgres function behind SupabaseStore (migration 0007) was exercised on embedded
 * Postgres for the same outcomes, including a rollback after the agent insert; the
 * SupabaseStore half is tested here against a fake client that records every call.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAgentId, generateKeyId, generateKeyPair, makeKeyDocument, signManifestProof, type KeyDocument, type SigningKey } from "@agenid/core";
import { buildApp } from "../src/app.js";
import { MemoryStore, type AgentRecord, type LedgerEvent, type RegisterAgentInput } from "../src/store.js";
import { SupabaseStore } from "../src/supabase-store.js";

const NOW = "2026-10-19T12:00:00Z";

function fixture() {
  const agentId = generateAgentId();
  const op = generateKeyPair();
  const doc = makeKeyDocument({ keyId: generateKeyId(), publicKey: op.publicKey, role: "operator", controller: agentId, createdAt: "2026-10-01T00:00:00Z" });
  const key: SigningKey = { privateKey: op.privateKey, document: doc };
  const manifest = {
    manifest_version: "1.0",
    agent_id: agentId,
    identity: { name: "Desk" },
    ownership: { operator: "Acme LLC", operator_domain: "acme.example", contact: "ops@acme.example" },
    purpose: { summary: "Answers the front desk line", channels: ["voice"] },
    disclosure: { is_ai: true, discloses_to_user: false, human_escalation: false },
  };
  const proof = signManifestProof(manifest, key, { createdAt: "2026-10-19T11:59:00Z", expiresAt: "2027-01-01T00:00:00Z" });
  return { agentId, doc, manifest, proof };
}

function input(agentId: string, doc: KeyDocument, n = 1): RegisterAgentInput {
  const record = { agent_id: agentId, manifest: {}, manifest_digest: "d", proof: {}, status: "ACTIVE", registered_at: NOW, updated_at: NOW } as unknown as AgentRecord;
  const events: LedgerEvent[] = [
    { event_id: `evt_${n}a`, agent_id: agentId, type: "key.published", occurred_at: NOW, detail_ref: { key_id: doc.key_id } },
    { event_id: `evt_${n}b`, agent_id: agentId, type: "agent.registered", occurred_at: NOW, detail_ref: { manifest_digest: "d" } },
  ];
  return { record, keyDocument: doc, events };
}

describe("MemoryStore.registerAgent", () => {
  it("writes the agent, the key and both events together", async () => {
    const s = new MemoryStore();
    const { agentId, doc } = fixture();
    expect(await s.registerAgent(input(agentId, doc))).toBe("registered");
    expect(await s.getAgent(agentId)).not.toBeNull();
    expect(await s.getKey(doc.key_id)).toEqual(doc);
    expect((await s.listEvents(agentId)).map((e) => e.type)).toEqual(["key.published", "agent.registered"]);
  });

  it("refuses an existing agent_id and writes nothing", async () => {
    const s = new MemoryStore();
    const { agentId, doc } = fixture();
    await s.registerAgent(input(agentId, doc, 1));
    expect(await s.registerAgent(input(agentId, doc, 2))).toBe("agent_exists");
    expect(await s.listEvents(agentId)).toHaveLength(2);
  });

  it("refuses a different key document under a published key_id and writes nothing", async () => {
    const s = new MemoryStore();
    const a = fixture();
    await s.registerAgent(input(a.agentId, a.doc));
    const other = generateAgentId();
    const substituted = { ...a.doc, public_key_jwk: { ...a.doc.public_key_jwk, x: "AAAA" } } as KeyDocument;
    expect(await s.registerAgent(input(other, substituted, 2))).toBe("key_conflict");
    expect(await s.getAgent(other)).toBeNull();
    expect(await s.getKey(a.doc.key_id)).toEqual(a.doc);
    expect(await s.listEvents(other)).toEqual([]);
  });
});

describe("SupabaseStore.registerAgent", () => {
  function recording(result: { data: unknown; error: { message: string } | null }) {
    const calls: Array<{ kind: string; name: string; args?: unknown }> = [];
    const client = {
      rpc: async (name: string, args: unknown) => {
        calls.push({ kind: "rpc", name, args });
        return result;
      },
      from: (name: string) => {
        calls.push({ kind: "from", name });
        throw new Error(`registerAgent must not touch table ${name} directly`);
      },
    };
    const store = new SupabaseStore({ url: "https://example.supabase.co", serviceRoleKey: "test" });
    (store as unknown as { client: unknown }).client = client;
    return { store, calls };
  }

  it("is exactly one call to register_agent, carrying all four writes", async () => {
    const { store, calls } = recording({ data: "registered", error: null });
    const { agentId, doc } = fixture();
    expect(await store.registerAgent(input(agentId, doc))).toBe("registered");
    expect(calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["rpc:register_agent"]);
    const args = calls[0]!.args as { p_agent: { agent_id: string }; p_key_id: string; p_key: unknown; p_events: Array<{ type: string }> };
    expect(args.p_agent.agent_id).toBe(agentId);
    expect(args.p_key_id).toBe(doc.key_id);
    expect(args.p_key).toEqual(doc);
    expect(args.p_events.map((e) => e.type)).toEqual(["key.published", "agent.registered"]);
  });

  it.each(["agent_exists", "key_conflict"] as const)("passes %s through", async (outcome) => {
    const { store } = recording({ data: outcome, error: null });
    const { agentId, doc } = fixture();
    expect(await store.registerAgent(input(agentId, doc))).toBe(outcome);
  });

  it("throws on a database error and on a result it does not recognize", async () => {
    const { agentId, doc } = fixture();
    await expect(recording({ data: null, error: { message: "boom" } }).store.registerAgent(input(agentId, doc))).rejects.toThrow(/boom/);
    await expect(recording({ data: "maybe", error: null }).store.registerAgent(input(agentId, doc))).rejects.toThrow(/unexpected result/);
  });
});

describe("POST /v1/agents goes through registerAgent", () => {
  class FailingStore extends MemoryStore {
    override async registerAgent(): Promise<never> {
      throw new Error("database unavailable");
    }
  }
  const store = new FailingStore();
  const app = buildApp({ store, now: () => NOW });
  beforeAll(async () => {
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it("leaves nothing behind when the write fails", async () => {
    const { agentId, doc, manifest, proof } = fixture();
    const res = await app.inject({ method: "POST", url: "/v1/agents", payload: { manifest, proof, key_document: doc } });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(await store.getAgent(agentId)).toBeNull();
    expect(await store.getKey(doc.key_id)).toBeNull();
    expect(await store.listEvents(agentId)).toEqual([]);
  });

  it("still reports both conflicts with their existing codes", async () => {
    const ok = new MemoryStore();
    const app2 = buildApp({ store: ok, now: () => NOW });
    await app2.ready();
    const { manifest, proof, doc } = fixture();
    expect((await app2.inject({ method: "POST", url: "/v1/agents", payload: { manifest, proof, key_document: doc } })).statusCode).toBe(201);
    const again = await app2.inject({ method: "POST", url: "/v1/agents", payload: { manifest, proof, key_document: doc } });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe("agent_exists");

    // Same key_id, different public key, new agent: refused before anything is written.
    const b = fixture();
    const op = generateKeyPair();
    const swapped = makeKeyDocument({ keyId: doc.key_id, publicKey: op.publicKey, role: "operator", controller: b.agentId, createdAt: "2026-10-01T00:00:00Z" });
    const swappedProof = signManifestProof(b.manifest, { privateKey: op.privateKey, document: swapped }, { createdAt: "2026-10-19T11:59:00Z", expiresAt: "2027-01-01T00:00:00Z" });
    const conflict = await app2.inject({ method: "POST", url: "/v1/agents", payload: { manifest: b.manifest, proof: swappedProof, key_document: swapped } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error).toBe("key_conflict");
    expect(await ok.getAgent(b.agentId)).toBeNull();
    expect(await ok.getKey(doc.key_id)).toEqual(doc);
    await app2.close();
  });
});

/**
 * The single-writer rule, enforced across the repository. A new registration path that
 * goes back to createAgent + putKey + appendEvent would reopen the partial-write window
 * without failing any behavioral test, so the shape itself is checked.
 */
describe("no registration path writes piecemeal", () => {
  const ROOT = path.resolve(__dirname, "../../..");
  const SCAN = ["packages/api/src", "packages/web/lib", "packages/web/app"];
  const STORE_IMPLS = new Set(["packages/api/src/store.ts", "packages/api/src/supabase-store.ts"]);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name)) files.push(path.relative(ROOT, p));
    }
  };
  SCAN.forEach((d) => walk(path.join(ROOT, d)));

  it("scans the expected tree", () => {
    expect(files).toContain("packages/api/src/app.ts");
    expect(files).toContain("packages/web/lib/register.ts");
  });

  it("nothing outside the store implementations calls createAgent", () => {
    const offenders = files.filter((f) => !STORE_IMPLS.has(f) && /\.createAgent\(/.test(fs.readFileSync(path.join(ROOT, f), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("nothing appends an agent.registered event on its own", () => {
    const offenders = files.filter((f) => /appendEvent\(\{[\s\S]{0,200}?"agent\.registered"/.test(fs.readFileSync(path.join(ROOT, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});

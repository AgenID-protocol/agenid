/**
 * The Retell integration end to end, minus the DOM: sign in "the browser", register
 * through the real bind route, then ask the identity endpoint what the agent may say.
 * Real crypto and a real MemoryStore throughout.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { MemoryStore } from "@agenid/api";
import { Manifest } from "@agenid/core";
import {
  generateKeyPair, hexEncode, keyPairFromPrivateHex, signAgentFleet, signAgentRevocation, type AgentBinding,
} from "../lib/client-crypto";
import { fleetKeyFile, registerFleet, retellAgentIdFrom, retellDescription, retellIdentityFunction } from "../lib/retell-fleet";
import { identityAnswer } from "../lib/identity-answer";
import { fetchEnvelope, type Envelope } from "../lib/api";
import { parseKeyFile } from "../components/DirectoryConsent";
import { revokeAgent } from "../lib/revoke";
import { __resetMemoryLimiter } from "../lib/rate-limit";

let store = new MemoryStore();
vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  const { buildEnvelope } = await import("@agenid/api");
  return {
    ...actual,
    API_URL: undefined,
    SITE_URL: "https://www.agenid.com",
    getStore: () => store,
    fetchEnvelope: async (id: string) => {
      if (!/^agenid:[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id)) return { status: 400, envelope: null, error: "invalid_agent_id" };
      const rec = await store.getAgent(id);
      if (!rec) return { status: 404, envelope: null, error: "agent_not_found" };
      return { status: 200, envelope: await buildEnvelope(store, rec, new Date().toISOString()) };
    },
  };
});

const DOMAIN = "acmehealth.com";
const INPUT = {
  operator: "Acme Health, Inc.",
  operatorDomain: DOMAIN,
  purposeSummary: "Books appointments.",
  contact: "ops@acmehealth.com",
  disclosesToUser: false,
  humanEscalation: false,
};

async function sign(ids: string[], keyPair = generateKeyPair()) {
  const bindings = await signAgentFleet(
    keyPair,
    ids.map((id, i) => ({
      agent_id: id,
      agent_name: `Agent ${i}`,
      channel: i % 2 ? ("chat" as const) : ("voice" as const),
      description: retellDescription(id),
    })),
    INPUT,
  );
  return { keyPair, bindings };
}

/** `fetch` as the wizard sees it, wired straight to the route handlers. */
const siteFetch = (async (url: string, init?: RequestInit) => {
  const req = new Request(new URL(url, "https://www.agenid.com"), init);
  if (url === "/api/retell/bind") return (await import("../app/api/retell/bind/route")).POST(req);
  const agenid = url.split("/").pop()!;
  const { fetchEnvelope: fe } = await import("@/lib/api");
  const r = await fe(agenid);
  return Response.json(r.envelope ?? { error: r.error }, { status: r.status });
}) as unknown as typeof fetch;

async function identity(id: string, retellAgentId?: string) {
  const { GET } = await import("../app/api/retell/identity/[agenid]/route");
  const q = retellAgentId === undefined ? "" : `?retell_agent_id=${encodeURIComponent(retellAgentId)}`;
  const res = await GET(new Request(`https://www.agenid.com/api/retell/identity/${id}${q}`), {
    params: Promise.resolve({ agenid: id }),
  });
  return { res, json: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  store = new MemoryStore();
  __resetMemoryLimiter();
});

describe("signing Retell agents", () => {
  it("states the Retell agent id and channel in a manifest the protocol accepts", async () => {
    const { bindings } = await sign(["agent_a", "agent_b"]);
    const [a, b] = bindings.map((x) => Manifest.parse(x.manifest));
    expect(retellAgentIdFrom(a!.identity.description)).toBe("agent_a");
    expect(a!.purpose.channels).toEqual(["voice"]);
    expect(b!.purpose.channels).toEqual(["chat"]);
  });

  it("reads back only what this flow writes", () => {
    for (const d of [undefined, "", "agent_a", "Our Retell agent ID: agent_a", "Retell agent ID: a b", "Retell agent ID: "]) {
      expect(retellAgentIdFrom(d)).toBeNull();
    }
    expect(() => retellDescription("a b")).toThrow();
  });
});

describe("registering a fleet", () => {
  it("registers every agent at the level the registry reports", async () => {
    const { bindings } = await sign(["agent_a", "agent_b"]);
    const r = await registerFleet(DOMAIN, bindings, [], siteFetch);
    expect(r).toMatchObject({ ok: true, level: "L1_REGISTERED" });
    expect(r.registered).toHaveLength(2);
  });

  it("sends no private key", async () => {
    const { bindings, keyPair } = await sign(["agent_a"]);
    let sent = "";
    await registerFleet(DOMAIN, bindings, [], ((u: string, i?: RequestInit) => {
      sent += String(i?.body ?? "");
      return siteFetch(u, i);
    }) as typeof fetch);
    expect(sent).toContain("manifest");
    expect(sent).not.toContain(hexEncode(keyPair.privateKey));
  });

  it("finishes after a lost response, without duplicating anyone", async () => {
    const { bindings } = await sign(["agent_a", "agent_b", "agent_c"]);
    const dropped = await registerFleet(DOMAIN, bindings.slice(0, 2), [], (async (u: string, i?: RequestInit) => {
      await siteFetch(u, i);
      throw new TypeError("network");
    }) as unknown as typeof fetch);
    expect(dropped).toMatchObject({ ok: false, registered: [] });

    const retry = await registerFleet(DOMAIN, bindings, dropped.registered, siteFetch);
    expect(retry.ok).toBe(true);
    expect([...retry.registered].sort()).toEqual(bindings.map((b) => b.agentId).sort());
  });

  it("does not treat someone else's record under the same id as success", async () => {
    const { bindings } = await sign(["agent_a"]);
    const conflicting: AgentBinding = { ...bindings[0]!, manifestDigest: "0".repeat(64) };
    expect((await registerFleet(DOMAIN, bindings, [], siteFetch)).ok).toBe(true);
    const r = await registerFleet(DOMAIN, [conflicting], [], siteFetch);
    expect(r).toMatchObject({ ok: false, registered: [] });
  });
});

describe("the fleet key file", () => {
  it("is read by the revocation and directory forms, and the key in it revokes an agent", async () => {
    const { bindings, keyPair } = await sign(["agent_a", "agent_b"]);
    await registerFleet(DOMAIN, bindings, [], siteFetch);
    const entries = parseKeyFile(fleetKeyFile(keyPair, hexEncode(keyPair.privateKey), bindings));
    if (typeof entries === "string") throw new Error(entries);
    expect(entries.map((e) => [e.agent_id, e.label])).toEqual(bindings.map((b) => [b.agentId, b.agentName]));

    const e = entries[1]!;
    const signed = signAgentRevocation(keyPairFromPrivateHex(e.private_key_hex), e.agent_id, e.key_id, "operator_request");
    expect((await revokeAgent(signed, { agentIdFromPath: e.agent_id })).ok).toBe(true);
    expect((await identity(bindings[1]!.agentId)).json.statement).toMatch(/has been revoked/);
    expect((await identity(bindings[0]!.agentId)).json.status).toBe("ACTIVE");
  });

  it("still reads a single-agent file, and refuses anything incomplete", () => {
    const key = "ab".repeat(32);
    expect(parseKeyFile(JSON.stringify({ agent_id: "a", key_id: "k", private_key_hex: key }))).toEqual([
      { agent_id: "a", key_id: "k", private_key_hex: key },
    ]);
    for (const bad of ["{", "null", "{}", JSON.stringify({ private_key_hex: key, agents: [] }), JSON.stringify({ private_key_hex: key, agents: [null] })]) {
      expect(typeof parseKeyFile(bad), bad).toBe("string");
    }
  });
});

describe("GET /api/retell/identity/{agenid}", () => {
  async function registered() {
    const { bindings } = await sign(["agent_a"]);
    await registerFleet(DOMAIN, bindings, [], siteFetch);
    return bindings[0]!.agentId;
  }

  it("describes L1 as the operator's own statement, never as verified", async () => {
    const { res, json } = await identity(await registered());
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(json).toMatchObject({ level: "L1_REGISTERED", verified: false, operator: INPUT.operator, operator_domain: DOMAIN });
    expect(json.statement).toMatch(/operator's own statement and has not been independently verified/);
    expect(json).not.toHaveProperty("retell_agent_match");
  });

  it("tells a backend whether the identity names the agent that took the call", async () => {
    const id = await registered();
    expect((await identity(id, "agent_a")).json.retell_agent_match).toBe("match");
    expect((await identity(id, "agent_copy")).json.retell_agent_match).toBe("mismatch");
    expect((await identity(id, "a b")).res.status).toBe(400);
  });

  it("says nothing about an agent that is not registered, or an id that is not one", async () => {
    const missing = await identity("agenid:01J8Z3K3F2QZ9X6V7R4T8N2W5Y");
    expect(missing.res.status).toBe(404);
    expect(missing.json).toEqual({ error: "agent_not_found" });
    expect((await identity("nope")).res.status).toBe(400);
  });

  it("an expired proof is described as expired, not as a bad signature", async () => {
    const id = await registered();
    const { fetchEnvelope: fe } = (await import("@/lib/api")) as { fetchEnvelope: typeof fetchEnvelope };
    const env = (await fe(id)).envelope as Envelope;
    const withProof = (proof_check: unknown) => identityAnswer({ ...env, proof_check } as Envelope, null);
    expect(withProof({ ok: false, code: "expired" }).statement).toMatch(/has expired/);
    const bad = withProof({ ok: false, code: "invalid_signature" });
    expect(bad.statement).toMatch(/does not check out/);
    expect(bad.verified).toBe(false);
    for (const code of ["not_yet_valid", "key_unavailable"]) {
      expect(withProof({ ok: false, code }).statement, code).toMatch(/cannot be confirmed right now/);
    }
  });

  it("is configured so Retell sends no call data", async () => {
    const fn = retellIdentityFunction("https://www.agenid.com", "agenid:01J8Z3K3F2QZ9X6V7R4T8N2W5Y");
    expect(fn.method).toBe("GET");
    const route = await import("../app/api/retell/identity/[agenid]/route");
    expect(route).not.toHaveProperty("POST");
  });
});

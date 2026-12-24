import { describe, it, expect } from "vitest";
import { readResolution } from "../src/resolution.js";

const ID = "agenid:01J8Z3K3F2QZ9X6V7R4T8N2W5Y";
const envelope = { agent_id: ID, status: "ACTIVE", verification: { level: "L1_REGISTERED" }, operator_key: { document: { key_id: "k" } } };

describe("resolve_agent_identity response handling", () => {
  it("reports what the resolver stated", () => {
    expect(readResolution(ID, envelope)).toMatchObject({ ok: true, status: "ACTIVE", level: "L1_REGISTERED", public_key: { key_id: "k" } });
  });

  it("passes REVOKED through", () => {
    expect(readResolution(ID, { ...envelope, status: "REVOKED" })).toMatchObject({ ok: true, status: "REVOKED" });
  });

  it.each([
    ["a non-JSON body", null],
    ["an array", []],
    ["an unrelated object", { hello: "world" }],
    ["an envelope with no level", { ...envelope, verification: {} }],
    ["an envelope with no status", { ...envelope, status: undefined }],
  ])("never invents a level for %s", (_name, body) => {
    const r = readResolution(ID, body);
    expect(r).toMatchObject({ ok: false, error: "invalid_resolver_response" });
    expect(r).not.toHaveProperty("level");
  });

  it("refuses an envelope for a different agent", () => {
    expect(readResolution(ID, { ...envelope, agent_id: "agenid:01JZZZZZZZZZZZZZZZZZZZZZZZ" })).toMatchObject({ ok: false, error: "agent_id_mismatch" });
  });
});

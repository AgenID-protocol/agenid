/**
 * Reads a resolver response into the tool's summary. Split out from index.ts so it can
 * be unit-tested without starting the stdio server.
 *
 * It never fills a gap. A 200 that is not a resolution envelope (a proxy's HTML page, a
 * misconfigured AGENID_API_BASE_URL) is a failure, not an L1 agent: reporting a level the
 * resolver did not state would be this server inventing a verification result.
 */
export type Resolution =
  | { ok: true; agent_id: string; status: string; level: string; public_key: unknown; envelope: Record<string, unknown> }
  | { ok: false; error: "invalid_resolver_response" | "agent_id_mismatch"; message: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function readResolution(requested: string, body: unknown): Resolution {
  const verification = isObject(body) && isObject(body.verification) ? body.verification : null;
  if (!isObject(body) || typeof body.agent_id !== "string" || typeof body.status !== "string" || typeof verification?.level !== "string") {
    return { ok: false, error: "invalid_resolver_response", message: "The resolver answered 200 without an AgenID resolution envelope. No status or level can be reported." };
  }
  if (body.agent_id !== requested) {
    return { ok: false, error: "agent_id_mismatch", message: "The resolver returned a different agent_id than the one requested." };
  }
  return {
    ok: true,
    agent_id: body.agent_id,
    status: body.status,
    level: verification.level,
    public_key: isObject(body.operator_key) ? (body.operator_key.document ?? null) : null,
    envelope: body,
  };
}

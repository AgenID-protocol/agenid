/**
 * POST /api/v1/agents/{agenid}/proof: replace an agent's current ManifestProof with a
 * newer one over the same manifest, signed by the same operator key.
 *
 * The rules live in `@agenid/api`'s renew.ts, the single implementation shared with the
 * Fastify registry; this route only shapes the request and response.
 *
 * WHAT IS ACCEPTED: public material only, the signed proof. The operator signs it where
 * the key lives (the browser tab at /renew, or their own tooling). No private key, and no
 * AgenID credential, can renew an agent's proof.
 *
 * Cross-origin callable, like registration: the signature is the authorization.
 */
import { API_URL } from "@/lib/api";
import { renewProof, renewalResponseBody } from "@/lib/renew";
import { POLICIES, checkRateLimit, rateLimitHeaders, tooManyRequests } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" };
const json = (body: unknown, status: number, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...extra } });

export async function POST(req: Request, ctx: { params: Promise<{ agenid: string }> }) {
  const rl = await checkRateLimit(req, POLICIES.register);
  if (!rl.allowed) return tooManyRequests(rl, { "access-control-allow-origin": "*" });
  const rlHeaders = rateLimitHeaders(rl);

  const { agenid } = await ctx.params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_json", message: "request body must be JSON" }, 400, rlHeaders);
  }

  // Same precedence as registration: a configured standalone registry is the writer.
  if (API_URL) {
    try {
      const r = await fetch(`${API_URL}/v1/agents/${encodeURIComponent(agenid)}/proof`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return json(await r.json(), r.status, rlHeaders);
    } catch (e) {
      console.error("registry proof renewal failed", { error: e instanceof Error ? e.message : e });
      return json({ error: "registry_unavailable", message: "upstream registry could not be reached" }, 503, rlHeaders);
    }
  }

  const result = await renewProof(body, { agentIdFromPath: agenid });
  if (!result.ok) {
    return json(
      { error: result.error, message: result.message, ...(result.issues ? { issues: result.issues } : {}) },
      result.status,
      rlHeaders,
    );
  }
  return json(renewalResponseBody(result), 200, rlHeaders);
}

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: { ...HEADERS, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" },
  });
}

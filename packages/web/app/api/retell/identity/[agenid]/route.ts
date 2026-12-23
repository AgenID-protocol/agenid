/**
 * GET /api/retell/identity/{agenid} — what a Retell agent says when asked who it is.
 *
 * Retell calls this as a custom function during a call. It is a read of the same public
 * envelope /api/resolve serves, reduced to a sentence that can be spoken. It is GET-only so
 * that Retell never sends the call object (transcript, phone numbers) here.
 *
 * `?retell_agent_id=` is for an operator's own backend: given the agent id from a webhook
 * whose Retell signature it has checked, it reports whether the signed manifest names that
 * same Retell agent. It proves nothing about an id the caller made up.
 *
 * No rate limit, matching /api/resolve, which does the same work. Every Retell customer's
 * calls arrive from one Retell address, so a per-client limit would be shared by all of them.
 */
import { fetchEnvelope } from "@/lib/api";
import { identityAnswer } from "@/lib/identity-answer";
import { RETELL_AGENT_ID } from "@/lib/retell-fleet";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" };
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: HEADERS });

export async function GET(req: Request, ctx: { params: Promise<{ agenid: string }> }) {
  const retellAgentId = new URL(req.url).searchParams.get("retell_agent_id");
  if (retellAgentId !== null && !RETELL_AGENT_ID.test(retellAgentId)) {
    return json({ error: "invalid_retell_agent_id", message: "`retell_agent_id` is not a Retell agent id" }, 400);
  }
  let agentId: string;
  try {
    agentId = decodeURIComponent((await ctx.params).agenid);
  } catch {
    return json({ error: "invalid_agent_id", message: "expected agenid:<ULID>" }, 400);
  }
  const { status, envelope, error } = await fetchEnvelope(agentId);
  if (!envelope) return json({ error }, status);
  return json(identityAnswer(envelope, retellAgentId), 200);
}

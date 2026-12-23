/**
 * What an agent may say about its own identity, computed from its resolution envelope.
 *
 * The trust decision is presentEnvelopeTrust's, the same one the card and badges use. This
 * only puts it into a sentence that can be spoken on a call, so it must never say more
 * than that decision does: at L1 the operator's claim is reported as the operator's claim.
 */
import { SITE_URL, type Envelope } from "@/lib/api";
import { presentEnvelopeTrust } from "@/lib/trust-presentation";
import { retellAgentIdFrom } from "@/lib/retell-fleet";

export type RetellAgentMatch = "match" | "mismatch" | "not_declared";

export interface IdentityAnswer {
  agent_id: string;
  status: string;
  level: string | null;
  verified: boolean;
  name: string;
  operator: string;
  operator_domain: string;
  statement: string;
  /** Present only when the caller asked about a specific Retell agent. */
  retell_agent_match?: RetellAgentMatch;
  card_url: string;
}

function statement(env: Envelope): string {
  const trust = presentEnvelopeTrust(env);
  const { operator, operator_domain: domain } = env.manifest.ownership;
  const lookup = "The public record is on agenid.com.";

  if (trust.tone === "verified") {
    return `This agent is registered with AgenID as "${env.manifest.identity.name}", operated by ${operator} at ${domain}. An independent authority has checked this: ${trust.cardLabel}. ${lookup}`;
  }
  if (trust.tone === "declared") {
    return `This agent is registered with AgenID as "${env.manifest.identity.name}". ${operator}, at ${domain}, signed a statement that it operates this agent. That is the operator's own statement and has not been independently verified. ${lookup}`;
  }
  if (env.status === "REVOKED") return `This AgenID identity has been revoked by its operator and should not be relied on. ${lookup}`;
  if (env.status === "SUSPENDED") return `This AgenID identity is suspended. ${lookup}`;
  // Expiry is a lapse, not tampering, and must not be spoken as though it were.
  if (env.proof_check.code === "expired") {
    return `The operator's signed statement for this AgenID identity has expired, so the identity cannot be confirmed right now. ${lookup}`;
  }
  // A key that could not be read, or a clock a moment ahead of ours, is not a bad signature.
  const undecided = env.proof_check.code === "not_yet_valid" || env.proof_check.code === "key_unavailable";
  if (trust.tone === "alert" && !undecided) return `The signature on this AgenID identity does not check out, so it should not be relied on. ${lookup}`;
  return `The state of this AgenID identity cannot be confirmed right now. ${lookup}`;
}

export function identityAnswer(env: Envelope, retellAgentId: string | null): IdentityAnswer {
  const trust = presentEnvelopeTrust(env);
  const declared = retellAgentIdFrom(env.manifest.identity.description);
  return {
    agent_id: env.agent_id,
    status: env.status,
    level: trust.level,
    verified: trust.verified,
    name: env.manifest.identity.name,
    operator: env.manifest.ownership.operator,
    operator_domain: env.manifest.ownership.operator_domain,
    statement: statement(env),
    ...(retellAgentId === null
      ? {}
      : { retell_agent_match: declared === null ? "not_declared" : declared === retellAgentId ? "match" : "mismatch" }),
    card_url: `${SITE_URL}/a/${env.agent_id}`,
  };
}

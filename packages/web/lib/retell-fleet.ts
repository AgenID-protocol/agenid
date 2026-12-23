/**
 * The Retell half of onboarding that runs in the operator's browser: what goes into the
 * signed manifest, the key file the operator keeps, submitting the fleet, and the function
 * they add to their Retell agent. Dependency-free so the wizard, server routes and tests
 * share one definition of each.
 */
import type { AgentBinding, ClientKeyPair } from "./client-crypto";

export const RETELL_AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DESCRIPTION_PREFIX = "Retell agent ID: ";

/**
 * The link between an AgenID and one Retell agent, stated inside the signed manifest.
 *
 * The v1.1.1 manifest is strict and `platform` is reserved, so there is no dedicated
 * member. `identity.description` is the operator's own signed free text, which makes this
 * a Retell onboarding convention and not a protocol change. It is what lets a backend
 * notice an AgenID that was copied onto a different Retell agent.
 */
export function retellDescription(retellAgentId: string): string {
  if (!RETELL_AGENT_ID.test(retellAgentId)) throw new Error("not a Retell agent id");
  return DESCRIPTION_PREFIX + retellAgentId;
}

export function retellAgentIdFrom(description: unknown): string | null {
  if (typeof description !== "string" || !description.startsWith(DESCRIPTION_PREFIX)) return null;
  const id = description.slice(DESCRIPTION_PREFIX.length);
  return RETELL_AGENT_ID.test(id) ? id : null;
}

/** One file for the whole fleet. /revoke and /agents read it and ask which agent is meant. */
export function fleetKeyFile(keyPair: ClientKeyPair, privateKeyHex: string, bindings: readonly AgentBinding[]): string {
  return JSON.stringify(
    {
      _warning: "PRIVATE KEY. Anyone holding this can sign as these agents. AgenID does not have a copy and cannot reset it.",
      key_type: "Ed25519",
      private_key_hex: privateKeyHex,
      public_key_b64u: keyPair.publicKeyB64u,
      agents: bindings.map((b) => ({
        agent_id: b.agentId,
        key_id: b.keyDocument.key_id,
        agent_name: b.agentName,
        retell_agent_id: b.retellAgentId,
      })),
    },
    null,
    2,
  );
}

export type FleetResult =
  | { ok: true; level: string; disclosures: string[]; registered: string[] }
  | { ok: false; message: string; registered: string[] };

/**
 * Submit a signed fleet, surviving an interrupted earlier attempt.
 *
 * The registry writes agents one at a time, so a failure part-way leaves earlier ones
 * registered, and a dropped response can leave all of them registered with the browser
 * none the wiser. Re-submitting those is `409 agent_exists`. That is only treated as
 * success when the registry's record carries the exact digest signed in this tab; any
 * other record under the same id is a real conflict and is reported as one.
 */
export async function registerFleet(
  domain: string,
  bindings: readonly AgentBinding[],
  alreadyRegistered: readonly string[] = [],
  doFetch: typeof fetch = fetch,
): Promise<FleetResult> {
  const done = new Set(alreadyRegistered);
  let level: string | null = null;
  let disclosures: string[] = [];

  const recorded = async (b: AgentBinding): Promise<boolean> => {
    const r = await doFetch(`/api/resolve/${b.agentId}`);
    if (!r.ok) return false;
    const env = (await r.json()) as {
      manifest_digest?: { value?: string };
      verification?: { level?: string };
    };
    if (env.manifest_digest?.value !== b.manifestDigest) return false;
    level = env.verification?.level ?? level;
    return true;
  };

  try {
    // Each pass either finishes, stops, or marks at least one more agent registered.
    for (;;) {
      const pending = bindings.filter((b) => !done.has(b.agentId));
      if (pending.length === 0) {
        if (level === null && !(await recorded(bindings[0]!))) {
          return { ok: false, message: "The registry did not confirm these agents.", registered: [...done] };
        }
        return { ok: true, level: level!, disclosures, registered: [...done] };
      }
      const res = await doFetch("/api/retell/bind", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // Public material only.
        body: JSON.stringify({
          domain,
          agents: pending.map((b) => ({
            manifest: b.manifest,
            proof: b.proof,
            key_document: b.keyDocument,
            retell_agent_id: b.retellAgentId,
            agent_name: b.agentName,
          })),
        }),
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (res.ok) {
        for (const b of pending) done.add(b.agentId);
        level = String(data.level);
        disclosures = Array.isArray(data.disclosures) ? (data.disclosures as string[]) : [];
        continue;
      }
      if (Array.isArray(data.registered_before_failure)) for (const id of data.registered_before_failure) done.add(String(id));
      const at = typeof data.index === "number" ? pending[data.index] : undefined;
      if (data.error === "agent_exists" && at && (await recorded(at))) {
        done.add(at.agentId);
        continue;
      }
      return { ok: false, message: String(data.message ?? data.error ?? "registration failed"), registered: [...done] };
    }
  } catch {
    return {
      ok: false,
      message: "The registry could not be reached. Try again; agents that did register will not be duplicated.",
      registered: [...done],
    };
  }
}

export function identityEndpoint(siteUrl: string, agentId: string): string {
  return `${siteUrl}/api/retell/identity/${agentId}`;
}

/**
 * The Retell custom function, in the shape Retell's API takes for a `general_tools` entry.
 *
 * GET on purpose: for POST, Retell sends the call object, which includes the transcript and
 * phone numbers. AgenID has no use for either, so the function is configured so that they
 * are never sent.
 */
export function retellIdentityFunction(siteUrl: string, agentId: string) {
  return {
    type: "custom",
    name: "check_agenid_identity",
    description:
      "Looks up this agent's public AgenID identity record. Call it when the person asks who you are, which company runs you, " +
      "or how they can check that you are genuine. Answer using only the `statement` in the result, and do not describe the " +
      "identity as verified unless the statement does. If the lookup fails, say you cannot confirm it right now.",
    url: identityEndpoint(siteUrl, agentId),
    method: "GET",
    speak_during_execution: true,
    speak_after_execution: true,
    timeout_ms: 10000,
  } as const;
}

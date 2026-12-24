/**
 * The single proof-renewal implementation, shared by the Fastify registry
 * (`POST /v1/agents/:agent_id/proof`) and the deployed web routes
 * (`packages/web/lib/renew.ts` is a thin wrapper that supplies the store).
 *
 * WHY IT EXISTS. Every ManifestProof carries `expires_at`, and /issue signs for 90 days.
 * Without a way to replace the stored proof, every registered agent stops verifying when
 * its proof runs out, and the operator cannot fix it even though they hold the key.
 *
 * WHAT A RENEWAL IS. A new `ManifestProof` over the SAME manifest, signed by the same
 * operator key. Spec v1.1.1 §9.6: re-attestation issues a new signed object and never
 * mutates an old one; §14: `GET /v1/agents/{agent_id}/proof` returns the current one. The
 * object, its schema and its verification are unchanged, so this needs no protocol change.
 *
 * WHAT IT IS NOT. It cannot change what the agent declares: the proof is verified against
 * the manifest the registry already stores, so a different digest is refused. It cannot
 * rotate the key: `key_id` must be the one the current proof names, because this
 * deployment has no key-rotation flow. It grants no verification level and touches no
 * assertion. It cannot bring back a REVOKED agent.
 *
 * REPLAY. `created_at` must be strictly later than the current proof's, so an older proof
 * (all of them were public) can never be put back. The store replaces the proof only if it
 * is still the one checked here, so two renewals in flight cannot leave the older in place.
 */
import {
  ManifestProof,
  verifyManifestProof,
  canonicalize,
  sha256,
  hex,
  generateUlid,
  type ManifestProof as ManifestProofType,
} from "@agenid/core";
import type { RegistryStore } from "./store.js";
import { registrationTime } from "./registration-time.js";

export type RenewResult =
  | { ok: true; agent_id: string; proof: ManifestProofType; previous_expires_at: string; recorded_at: string }
  | { ok: false; status: number; error: string; message: string; issues?: unknown[] };

const fail = (status: number, error: string, message: string, issues?: unknown[]): RenewResult => ({
  ok: false,
  status,
  error,
  message,
  ...(issues ? { issues } : {}),
});

/** sha256 over the RFC 8785 bytes of the full signed proof: what the ledger points at. */
export function proofDigestHex(proof: ManifestProofType): string {
  return hex(sha256(new TextEncoder().encode(canonicalize(proof))));
}

export async function renewProofRequest(
  body: unknown,
  store: RegistryStore,
  opts: { now?: Date; agentIdFromPath?: string } = {},
): Promise<RenewResult> {
  const parsed = ManifestProof.safeParse(body);
  if (!parsed.success) {
    // Issue paths and messages only, never the submitted values.
    const issues = parsed.error.issues.map((i) => ({ path: i.path, message: i.message }));
    return fail(400, "invalid_proof", "proof failed schema validation", issues);
  }
  const proof = parsed.data;

  if (opts.agentIdFromPath !== undefined && opts.agentIdFromPath !== proof.agent_id) {
    return fail(400, "agent_id_mismatch", "proof.agent_id must equal the agent identifier in the request path");
  }

  // Same bounded forward-skew policy as registration, for the same reason.
  const time = registrationTime(proof.created_at, opts.now ?? new Date());
  if (!time.ok) return fail(400, time.code, time.message);

  let agent;
  let key;
  try {
    agent = await store.getAgent(proof.agent_id);
    key = agent ? await store.getKey(proof.key_id) : null;
  } catch {
    return fail(503, "registry_unavailable", "the registry could not be read; nothing was changed");
  }
  if (!agent) return fail(404, "agent_not_found", "no agent is registered under this identifier");
  if (agent.status === "REVOKED") {
    return fail(409, "agent_revoked", "this agent is revoked; revocation is permanent and its proof cannot be renewed");
  }

  // Standing, before the signature: the key must be THIS agent's operator key.
  if (agent.proof.key_id !== proof.key_id) {
    return fail(403, "key_not_operator", "key_id is not the operator key that signed this agent's current manifest proof");
  }
  if (!key || key.role !== "operator" || key.controller !== proof.agent_id) {
    return fail(403, "key_not_operator", "key_id does not resolve to this agent's operator key");
  }

  // Against the manifest the registry already holds: a renewal cannot change a declaration.
  const check = verifyManifestProof(proof, agent.manifest, key, { now: time.now });
  if (!check.ok) {
    switch (check.code) {
      case "signature_invalid":
        return fail(403, "signature_invalid", "the signature does not verify against the operator key");
      case "key_not_active_at_signing_time":
        return fail(403, "key_not_active", "the operator key was not active at created_at");
      case "manifest_digest_mismatch":
        return fail(400, "manifest_digest_mismatch", "the proof does not match the registered manifest; a renewal cannot change what the agent declares");
      case "expired":
        return fail(400, "expired", "the submitted proof has already expired; sign one with a later expires_at");
      default:
        return fail(400, check.code, "the proof does not verify against the registered manifest and operator key");
    }
  }

  if (Date.parse(proof.created_at) <= Date.parse(agent.proof.created_at)) {
    return fail(409, "proof_not_newer", "created_at must be later than the current proof's; an earlier proof cannot replace a later one");
  }

  let outcome;
  try {
    outcome = await store.renewProof({
      agent_id: proof.agent_id,
      proof,
      previous_signature: agent.proof.signature,
      recorded_at: time.registeredAt,
      event_id: `evt_${generateUlid()}`,
      detail_ref: {
        proof_digest: proofDigestHex(proof),
        previous_proof_digest: proofDigestHex(agent.proof),
        expires_at: proof.expires_at,
      },
    });
  } catch (e) {
    console.error("proof renewal failed", { error: e instanceof Error ? e.message : e });
    return fail(503, "registry_unavailable", "the registry could not be written to; nothing was changed");
  }
  if (outcome === "not_found") return fail(404, "agent_not_found", "no agent is registered under this identifier");
  if (outcome === "revoked") {
    return fail(409, "agent_revoked", "this agent is revoked; revocation is permanent and its proof cannot be renewed");
  }
  if (outcome === "proof_changed") {
    return fail(409, "proof_changed", "another renewal was recorded first; read the current proof before signing again");
  }

  return {
    ok: true,
    agent_id: proof.agent_id,
    proof,
    previous_expires_at: agent.proof.expires_at,
    recorded_at: time.registeredAt,
  };
}

/** Every renewal response carries these, so the surfaces cannot drift apart. */
export const RENEWAL_DISCLOSURES = [
  "A renewal re-signs the same manifest with the same operator key. It changes nothing the agent declares.",
  "It shows the operator still holds the key. It is not a verification: no level is granted or raised.",
  "The new proof has its own expiry date. Verification fails after it unless the operator renews again.",
] as const;

/** The success body, built in one place so both servers answer identically. */
export function renewalResponseBody(r: Extract<RenewResult, { ok: true }>) {
  return {
    agent_id: r.agent_id,
    created_at: r.proof.created_at,
    expires_at: r.proof.expires_at,
    previous_expires_at: r.previous_expires_at,
    recorded_at: r.recorded_at,
    proof_digest: { alg: "sha-256" as const, value: proofDigestHex(r.proof) },
    links: { card: `/a/${r.agent_id}`, envelope: `/api/resolve/${r.agent_id}` },
    disclosures: RENEWAL_DISCLOSURES,
  };
}

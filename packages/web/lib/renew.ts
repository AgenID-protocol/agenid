/**
 * Proof renewal for the deployed registry. The rules live in `@agenid/api`'s `renew.ts`,
 * the single implementation shared with the Fastify registry; this wrapper only supplies
 * the deployment's store.
 */
import { renewProofRequest, type RenewResult, type RegistryStore } from "@agenid/api";
import { getStore } from "@/lib/api";

export { RENEWAL_DISCLOSURES, renewalResponseBody, proofDigestHex, type RenewResult } from "@agenid/api";

export function renewProof(
  body: unknown,
  opts: { now?: Date; store?: RegistryStore; agentIdFromPath?: string } = {},
): Promise<RenewResult> {
  return renewProofRequest(body, opts.store ?? getStore(), { now: opts.now, agentIdFromPath: opts.agentIdFromPath });
}

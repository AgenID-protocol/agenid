/**
 * Browser-side Ed25519 key generation, JCS canonicalization, and ManifestProof signing.
 *
 * SECURITY INVARIANT: private keys are generated HERE (in the browser) and NEVER
 * leave the client. Only the public key, manifest, and signed proof are sent to
 * the server. This module uses @noble/curves for Ed25519 (pure JS, no Node deps)
 * and implements the subset of AgenID v1.1.1 JCS (§5) and signing (§7) needed
 * for the onboarding wizard.
 */
import { ed25519 } from "@noble/curves/ed25519";

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

export function hexEncode(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function b64uEncode(bytes: Uint8Array): string {
  const binStr = Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  return btoa(binStr).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64uDecode(s: string): Uint8Array {
  const binStr = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binStr, (c) => c.charCodeAt(0));
}

// ---------------------------------------------------------------------------
// RFC 8785 JCS — minimal browser-side implementation
// ---------------------------------------------------------------------------

function jcsSerialize(value: unknown, out: string[]): void {
  if (value === null) { out.push("null"); return; }
  switch (typeof value) {
    case "boolean": out.push(value ? "true" : "false"); return;
    case "number": {
      if (!Number.isFinite(value)) throw new Error("Non-finite number in JCS");
      out.push(JSON.stringify(value));
      return;
    }
    case "string": out.push(JSON.stringify(value)); return;
    case "object": {
      if (Array.isArray(value)) {
        out.push("[");
        for (let i = 0; i < value.length; i++) {
          if (i > 0) out.push(",");
          jcsSerialize(value[i], out);
        }
        out.push("]");
        return;
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      out.push("{");
      let first = true;
      for (const k of keys) {
        const v = obj[k];
        if (v === undefined) continue;
        if (!first) out.push(",");
        first = false;
        out.push(JSON.stringify(k), ":");
        jcsSerialize(v, out);
      }
      out.push("}");
      return;
    }
    default: throw new Error(`Unserializable value: ${typeof value}`);
  }
}

function canonicalizeToBytes(value: unknown): Uint8Array {
  const out: string[] = [];
  jcsSerialize(value, out);
  return new TextEncoder().encode(out.join(""));
}

// ---------------------------------------------------------------------------
// SHA-256 (Web Crypto)
// ---------------------------------------------------------------------------

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as ArrayBufferView<ArrayBuffer>);
  return hexEncode(new Uint8Array(digest));
}

// ---------------------------------------------------------------------------
// ULID generation (simple browser-compatible)
// ---------------------------------------------------------------------------

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function encodeUlid(time: number, random: Uint8Array): string {
  // 10 chars timestamp (48-bit ms), 16 chars randomness (80 bits)
  let ts = "";
  let t = time;
  for (let i = 0; i < 10; i++) {
    ts = CROCKFORD[t & 0x1f] + ts;
    t = Math.floor(t / 32);
  }
  let rnd = "";
  // Use 10 random bytes for 16 base32 chars (80 bits)
  const bits = Array.from(random.slice(0, 10));
  let buffer = 0;
  let bitsInBuffer = 0;
  for (const byte of bits) {
    buffer = (buffer << 8) | byte;
    bitsInBuffer += 8;
    while (bitsInBuffer >= 5) {
      bitsInBuffer -= 5;
      rnd += CROCKFORD[(buffer >> bitsInBuffer) & 0x1f];
    }
  }
  return ts + rnd;
}

function generateUlid(): string {
  const random = new Uint8Array(10);
  crypto.getRandomValues(random);
  return encodeUlid(Date.now(), random);
}

// ---------------------------------------------------------------------------
// Key generation and signing
// ---------------------------------------------------------------------------

export interface ClientKeyPair {
  privateKey: Uint8Array; // 32-byte seed — NEVER leaves the browser
  publicKey: Uint8Array;  // 32-byte public key
  publicKeyHex: string;
  publicKeyB64u: string;
}

export function generateKeyPair(): ClientKeyPair {
  const privateKey = ed25519.utils.randomPrivateKey();
  const publicKey = ed25519.getPublicKey(privateKey);
  return {
    privateKey,
    publicKey,
    publicKeyHex: hexEncode(publicKey),
    publicKeyB64u: b64uEncode(publicKey),
  };
}

/** How long a proof signed in the browser is valid: the same at issuance and at renewal. */
export const PROOF_VALIDITY_DAYS = 90;
const proofExpiry = (from: Date) => new Date(from.getTime() + PROOF_VALIDITY_DAYS * 24 * 60 * 60 * 1000).toISOString();

export interface ManifestInput {
  operator: string;
  operatorDomain: string;
  disclosesToUser: boolean;
  humanEscalation: boolean;
  purposeSummary: string;
  contact?: string;
  description?: string;
  /** §6.1 purpose.channels. Defaults to ["voice"] for the Retell path that predates this field. */
  channels?: Array<"voice" | "sms" | "chat" | "email" | "api">;
}

/** One signed agent: manifest + operator-signed ManifestProof + operator KeyDocument. */
export interface SignedAgent {
  agentId: string;
  keyId: string;
  manifest: Record<string, unknown>;
  proof: Record<string, unknown>;
  keyDocument: Record<string, unknown>;
  manifestDigest: string;
}

/**
 * Build, digest and sign ONE agent's manifest. This is the single signing path in the
 * browser — `signAgentFleet` is a loop over it, so the Retell flow and the generic
 * issuance flow can never drift into producing differently-shaped proofs.
 *
 * The private key is used here and never returned, serialized or transmitted.
 */
export async function signAgent(
  keyPair: ClientKeyPair,
  agentName: string,
  input: ManifestInput,
  clock: { now?: Date } = {},
): Promise<SignedAgent> {
  const nowDate = clock.now ?? new Date();
  const now = nowDate.toISOString();
  const expiresAt = proofExpiry(nowDate);

  const agentId = `agenid:${generateUlid()}`;
  const keyId = `agenid:key:${generateUlid()}`;

  // §6.1 Manifest
  const manifest: Record<string, unknown> = {
    manifest_version: "1.0",
    agent_id: agentId,
    identity: {
      name: agentName,
      ...(input.description ? { description: input.description } : {}),
    },
    ownership: {
      operator: input.operator,
      operator_domain: input.operatorDomain,
      ...(input.contact ? { contact: input.contact } : {}),
    },
    purpose: {
      summary: input.purposeSummary,
      channels: input.channels && input.channels.length > 0 ? input.channels : ["voice"],
    },
    disclosure: {
      is_ai: true,
      discloses_to_user: input.disclosesToUser,
      human_escalation: input.humanEscalation,
    },
  };

  // §6.1 / §8.2 — digest over RFC 8785 canonical bytes.
  const manifestDigest = await sha256Hex(canonicalizeToBytes(manifest));

  // §9.1 KeyDocument — public material only.
  const keyDocument: Record<string, unknown> = {
    key_id: keyId,
    key_type: "Ed25519",
    public_key_b64u: keyPair.publicKeyB64u,
    role: "operator",
    controller: agentId,
    created_at: now,
    status: "active",
    retired_at: null,
    revoked_at: null,
  };

  // §6.2 ManifestProof payload.
  const proofPayload: Record<string, unknown> = {
    $schema: "https://agenid.com/schemas/v1.1.1/manifest-proof.json",
    proof_type: "manifest_self_declaration",
    agent_id: agentId,
    manifest_version: "1.0",
    manifest_digest: { alg: "sha-256", value: manifestDigest },
    key_id: keyId,
    created_at: now,
    expires_at: expiresAt,
  };

  // §7 — sign the canonical bytes of the payload WITHOUT a `signature` member.
  const signature = ed25519.sign(canonicalizeToBytes(proofPayload), keyPair.privateKey);

  return {
    agentId,
    keyId,
    manifest,
    proof: { ...proofPayload, signature: b64uEncode(signature) },
    keyDocument,
    manifestDigest,
  };
}

export interface AgentBinding {
  retellAgentId: string;
  agentName: string;
  agentId: string;
  manifest: Record<string, unknown>;
  proof: Record<string, unknown>;
  keyDocument: Record<string, unknown>;
  manifestDigest: string;
}

/**
 * Build manifests and sign ManifestProofs for a fleet of Retell agents.
 * A thin loop over `signAgent` — all crypto lives there. Returns only public material.
 */
export async function signAgentFleet(
  keyPair: ClientKeyPair,
  agents: Array<{ agent_id: string; agent_name: string; channel?: "voice" | "chat"; description?: string }>,
  input: ManifestInput,
): Promise<AgentBinding[]> {
  const results: AgentBinding[] = [];
  for (const agent of agents) {
    const signed = await signAgent(keyPair, agent.agent_name || "Unnamed Retell Agent", {
      ...input,
      ...(agent.channel ? { channels: [agent.channel] } : {}),
      ...(agent.description ? { description: agent.description } : {}),
    });
    results.push({
      retellAgentId: agent.agent_id,
      agentName: agent.agent_name,
      agentId: signed.agentId,
      manifest: signed.manifest,
      proof: signed.proof,
      keyDocument: signed.keyDocument,
      manifestDigest: signed.manifestDigest,
    });
  }
  return results;
}


// ---------------------------------------------------------------------------
// Directory consent (registry feature, not a protocol object)
// ---------------------------------------------------------------------------

/** Must equal DIRECTORY_CONSENT_TYPE in lib/directory.ts (test-pinned). */
const DIRECTORY_CONSENT_TYPE = "agenid.directory.consent.v1";

/**
 * Sign a directory listing consent with the agent's operator key, in the browser.
 * Same construction as every other signature here: RFC 8785 canonical bytes of the
 * payload without `signature`, pure Ed25519. Only the returned object is ever sent.
 */
export function signDirectoryConsent(
  keyPair: ClientKeyPair,
  agentId: string,
  keyId: string,
  listed: boolean,
  now: Date = new Date(),
): { type: string; agent_id: string; key_id: string; listed: boolean; created_at: string; signature: string } {
  const payload = { type: DIRECTORY_CONSENT_TYPE, agent_id: agentId, key_id: keyId, listed, created_at: now.toISOString() };
  const signature = ed25519.sign(canonicalizeToBytes(payload), keyPair.privateKey);
  return { ...payload, signature: b64uEncode(signature) };
}

/** Rebuild a key pair from the 32-byte seed in the key file /issue offers for download. */
export function keyPairFromPrivateHex(hex: string): ClientKeyPair {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("private key must be 64 hex characters");
  const privateKey = new Uint8Array(32);
  for (let i = 0; i < 32; i++) privateKey[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const publicKey = ed25519.getPublicKey(privateKey);
  return { privateKey, publicKey, publicKeyHex: hexEncode(publicKey), publicKeyB64u: b64uEncode(publicKey) };
}

// ---------------------------------------------------------------------------
// Agent revocation (v1.2-draft Revocation object, revokes_type "agent")
// ---------------------------------------------------------------------------

/** Must equal REVOCATION_SCHEMA_ID in @agenid/core (test-pinned). */
const REVOCATION_SCHEMA_ID = "https://agenid.com/schemas/v1.2/revocation.json";

/** Must equal @agenid/core's RevocationReason enum (test-pinned). */
export const REVOCATION_REASONS = [
  "key_compromise",
  "superseded",
  "no_longer_authorized",
  "operator_request",
  "agent_retired",
  "issued_in_error",
  "unspecified",
] as const;
export type ClientRevocationReason = (typeof REVOCATION_REASONS)[number];

export interface SignedRevocation {
  $schema: string;
  revocation_id: string;
  revokes: string;
  revokes_type: "agent";
  reason: ClientRevocationReason;
  revoked_at: string;
  key_id: string;
  signature: string;
}

/**
 * Sign a permanent agent revocation with the agent's operator key, in the browser.
 * RFC 8785 canonical bytes of the object without `signature` (`$schema` included), pure
 * Ed25519 — the same construction @agenid/core's signRevocation uses, cross-checked by test.
 * Only the returned object is ever sent.
 */
export function signAgentRevocation(
  keyPair: ClientKeyPair,
  agentId: string,
  keyId: string,
  reason: ClientRevocationReason,
  now: Date = new Date(),
): SignedRevocation {
  const payload = {
    $schema: REVOCATION_SCHEMA_ID,
    revocation_id: `revocation:${generateUlid()}`,
    revokes: agentId,
    revokes_type: "agent" as const,
    reason,
    revoked_at: now.toISOString(),
    key_id: keyId,
  };
  const signature = ed25519.sign(canonicalizeToBytes(payload), keyPair.privateKey);
  return { ...payload, signature: b64uEncode(signature) };
}

// ---------------------------------------------------------------------------
// Proof renewal (ManifestProof, spec v1.1.1 §6.2 and §9.6)
// ---------------------------------------------------------------------------

/** The parts of a resolution envelope a renewal needs. */
export interface RenewableRecord {
  agent_id: string;
  status: string;
  manifest: Record<string, unknown>;
  proof: Record<string, unknown>;
}

/**
 * Before signing anything the registry returned, check that it is what this operator
 * already signed: the current proof must verify under THIS key, and the manifest must
 * match the digest that proof binds. Without this, a registry (or anything between it and
 * the browser) could hand over an altered manifest and collect a valid signature on it.
 * Expiry is ignored on purpose: an expired proof is the usual reason to be here.
 *
 * Returns null when it is safe to sign, or a sentence for the operator.
 */
export async function checkRenewable(
  keyPair: ClientKeyPair,
  agentId: string,
  keyId: string,
  record: RenewableRecord,
): Promise<string | null> {
  const { signature, ...payload } = record.proof;
  if (record.agent_id !== agentId || payload.agent_id !== agentId || record.manifest.agent_id !== agentId) {
    return "The registry returned a record for a different agent. Nothing was signed.";
  }
  if (record.status === "REVOKED") return "This agent is revoked. Revocation is permanent, so its proof cannot be renewed.";
  if (payload.key_id !== keyId) return "This key file is not the operator key for this agent.";

  let signedByThisKey = false;
  try {
    signedByThisKey =
      typeof signature === "string" && ed25519.verify(b64uDecode(signature), canonicalizeToBytes(payload), keyPair.publicKey);
  } catch {
    signedByThisKey = false;
  }
  if (!signedByThisKey) return "The current proof was not signed by the key in this file. Nothing was signed.";

  const digest = (payload.manifest_digest as { value?: unknown } | undefined)?.value;
  if ((await sha256Hex(canonicalizeToBytes(record.manifest))) !== digest) {
    return "The registry's copy of the manifest is not the one you signed. Nothing was signed.";
  }
  return null;
}

/**
 * Sign a fresh ManifestProof over a manifest already checked by `checkRenewable`. Same
 * object, same construction as issuance, with new `created_at` and `expires_at`. Throws
 * if the check fails, so no caller can sign an unchecked manifest. Only the returned
 * object is ever sent.
 */
export async function signProofRenewal(
  keyPair: ClientKeyPair,
  agentId: string,
  keyId: string,
  record: RenewableRecord,
  now: Date = new Date(),
): Promise<Record<string, unknown>> {
  const problem = await checkRenewable(keyPair, agentId, keyId, record);
  if (problem) throw new Error(problem);
  const { signature: _old, ...current } = record.proof;
  const payload = { ...current, created_at: now.toISOString(), expires_at: proofExpiry(now) };
  const signature = ed25519.sign(canonicalizeToBytes(payload), keyPair.privateKey);
  return { ...payload, signature: b64uEncode(signature) };
}

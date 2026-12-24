#!/usr/bin/env node
/**
 * @agenid/mcp-server — Model Context Protocol server for AgenID.
 *
 * Exposes three stdio tools so any MCP-compatible client (Claude Desktop, Cursor,
 * Windsurf, or a custom agent) can resolve an agent identity against the public
 * registry, independently verify a signed manifest payload, or scaffold a fresh
 * operator keypair + skeleton manifest — all against `@agenid/core`, the same
 * canonicalization/crypto engine the registry and conformance suite use.
 *
 * No storage, no registry writes. `resolve_agent_identity` is the one tool that
 * makes a network call (to the public read-only resolver); the other two are
 * pure, local, and never touch the network.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  canonicalizeToBytes,
  b64uEncode,
  hex,
  sha256,
  verifyBytes,
  generateKeyPair,
  generateAgentId,
  generateKeyId,
  makeKeyDocument,
  PROTOCOL_VERSION,
} from "@agenid/core";
import { readFileSync } from "node:fs";
import { decodeSignature, decodePublicKey } from "./codec.js";
import { readResolution } from "./resolution.js";

/** Base URL of the AgenID public resolver. Override for local dev against `pnpm --filter @agenid/web dev`. */
const AGENID_API_BASE_URL = (process.env.AGENID_API_BASE_URL ?? "https://www.agenid.com").replace(/\/$/, "");

/** Read from the shipped manifest, so the version announced over MCP cannot drift from the one installed. */
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")) as { version: string };

const server = new McpServer({
  name: "agenid-mcp",
  version,
  title: "AgenID",
});

// ---------------------------------------------------------------------------
// resolve_agent_identity
// ---------------------------------------------------------------------------
server.registerTool(
  "resolve_agent_identity",
  {
    title: "Resolve AgenID Identity",
    description:
      "Look up an AI agent's identity record in the public AgenID registry by its `agenid:<ULID>` identifier. " +
      "Calls the read-only resolver at `{AGENID_API_BASE_URL}/api/resolve/{agenid}` (default https://www.agenid.com) " +
      "and returns the current verification level (L1_REGISTERED through L4_DEPLOYMENT_VERIFIED), the operator's " +
      "public key document, and the full resolution envelope so the result can be independently re-verified without " +
      "trusting this call.",
    inputSchema: {
      agenid: z.string().describe("Agent identifier in the form agenid:<ULID>, e.g. agenid:01J8Z3K3F2QZ9X6V7R4T8N2W5Y"),
    },
  },
  async ({ agenid }) => {
    const url = `${AGENID_API_BASE_URL}/api/resolve/${encodeURIComponent(agenid)}`;
    try {
      const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      const body = (await res.json().catch(() => null)) as Record<string, any> | null;
      if (!res.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, status: res.status, error: body?.error ?? "resolve_failed", agent_id: agenid, source: url }, null, 2),
            },
          ],
        };
      }
      const resolution = readResolution(agenid, body);
      return {
        ...(resolution.ok ? {} : { isError: true }),
        content: [{ type: "text", text: JSON.stringify({ ...resolution, source: url }, null, 2) }],
      };
    } catch (e) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: "network_error", message: e instanceof Error ? e.message : String(e), source: url }, null, 2) }],
      };
    }
  },
);

// ---------------------------------------------------------------------------
// verify_agent_manifest
// ---------------------------------------------------------------------------
server.registerTool(
  "verify_agent_manifest",
  {
    title: "Verify AgenID Signed Payload (Ed25519 / RFC 8785 JCS)",
    description:
      "Stateless, offline Ed25519 (RFC 8032) signature verification over an RFC 8785 JCS canonicalized payload. " +
      "No network call, no registry lookup, no trust in AgenID's own servers. This is the same low-level " +
      "canonicalization + verification primitive @agenid/core uses internally. " +
      "IMPORTANT — the AgenID protocol never signs a bare Manifest: a ManifestProof signs the ManifestProof " +
      "payload (agent_id, manifest_version, manifest_digest, key_id, created_at, expires_at), not the manifest " +
      "itself. To verify a real ManifestProof, pass that proof object (every field except `signature`) as " +
      "`payload` — passing the bare manifest will correctly report `valid: false`, not throw, since it is " +
      "signing a different set of bytes than the proof committed to.",
    inputSchema: {
      payload: z.record(z.string(), z.unknown()).describe("The exact signed object as a JSON object, without its `signature` field — for a ManifestProof this is the proof payload (agent_id, manifest_version, manifest_digest, key_id, created_at, expires_at), NOT the bare manifest."),
      signature: z.string().describe("Base64url-encoded (unpadded) 64-byte Ed25519 signature, e.g. from a ManifestProof's `signature` field."),
      publicKey: z.string().describe("Hex-encoded 32-byte Ed25519 public key of the signer."),
    },
  },
  async ({ payload, signature, publicKey }) => {
    try {
      const canonicalBytes = canonicalizeToBytes(payload);
      const sigBytes = decodeSignature(signature);
      const pubKeyBytes = decodePublicKey(publicKey);
      const valid = verifyBytes(pubKeyBytes, canonicalBytes, sigBytes);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: valid,
                valid,
                algorithm: "Ed25519",
                canonicalization: "RFC 8785 JCS",
                canonical_sha256_hex: hex(sha256(canonicalBytes)),
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch (e) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ ok: false, valid: false, error: e instanceof Error ? e.message : String(e) }, null, 2) }],
      };
    }
  },
);


// ---------------------------------------------------------------------------
// generate_keypair
// ---------------------------------------------------------------------------
server.registerTool(
  "generate_keypair",
  {
    title: "Generate AgenID Operator Keypair",
    description:
      "Generate a fresh Ed25519 keypair for a new AgenID operator, plus a skeleton `agenid.json` manifest and operator " +
      "key document pre-filled for the given domain. Generated locally and never sent to AgenID. The private key is " +
      "returned in this result, so it is visible to the calling AI client and may be kept in its conversation history. The caller is responsible for storing the private key securely " +
      "and completing the manifest (identity, purpose, disclosure) before signing and registering.",
    inputSchema: {
      domain: z.string().describe("The operator's domain, e.g. example.com — used as ownership.operator_domain and the key controller."),
    },
  },
  async ({ domain }) => {
    const keyPair = generateKeyPair();
    const agentId = generateAgentId();
    const keyId = generateKeyId();
    // NOT truncated to whole seconds. `Rfc3339Utc` permits fractional seconds, and
    // truncation only ever moves an instant backward — the fourth surviving copy of a
    // pattern that was removed from three other files after it failed registrations
    // outright. Normalize a timestamp's spelling, never its precision.
    const createdAt = new Date().toISOString();
    const keyDocument = makeKeyDocument({
      keyId,
      publicKey: keyPair.publicKey,
      role: "operator",
      controller: agentId,
      createdAt,
    });
    const manifestSkeleton = {
      manifest_version: "1.0" as const,
      agent_id: agentId,
      identity: { name: "REPLACE_WITH_AGENT_NAME", description: "REPLACE_WITH_A_SHORT_DESCRIPTION" },
      ownership: { operator: "REPLACE_WITH_OPERATOR_LEGAL_NAME", operator_domain: domain },
      purpose: { summary: "REPLACE_WITH_WHAT_THIS_AGENT_DOES", channels: ["api"] },
      /**
       * `discloses_to_user` and `human_escalation` default to FALSE, deliberately.
       *
       * Every other field in this skeleton is a REPLACE_WITH_ marker, which makes the
       * contract obvious: the caller supplies it. These two were the exception — they
       * arrived pre-set to `true`, so a caller who filled in the markers and signed
       * would publish two behavioral claims nobody ever made, under their own key.
       *
       * They cannot be inferred from a domain or from anything this tool can see, and
       * `false` is the only safe default for a claim about real-world behavior: it
       * under-claims, which is recoverable, instead of over-claiming, which is not.
       */
      disclosure: { is_ai: true, discloses_to_user: false, human_escalation: false },
    };
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: true,
              protocol_version: PROTOCOL_VERSION,
              agent_id: agentId,
              key_id: keyId,
              private_key_b64u: b64uEncode(keyPair.privateKey),
              private_key_warning: "Keep this secret. It is never sent to AgenID and cannot be recovered if lost.",
              public_key_b64u: b64uEncode(keyPair.publicKey),
              public_key_hex: hex(keyPair.publicKey),
              key_document: keyDocument,
              manifest_skeleton: manifestSkeleton,
              next_steps: [
                "Fill in identity.name, identity.description, ownership.operator, purpose.summary, and purpose.channels.",
                "Set disclosure.discloses_to_user and disclosure.human_escalation to what is ACTUALLY true of this agent. They default to false. They are signed claims about real-world behavior, so do not set either to true unless the operator has confirmed it.",
                "Sign the completed manifest with signManifestProof() from @agenid/core using this private key.",
                "POST { manifest, proof, key_document } to https://www.agenid.com/api/v1/agents to register. " +
                  "A 201 returns your agenid and confirms L1_REGISTERED — a self-declaration that verifies, not a " +
                  "third-party check of the operator or domain. (A self-hosted @agenid/api instance exposes the same " +
                  "contract at /v1/agents.)",
              ],
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);

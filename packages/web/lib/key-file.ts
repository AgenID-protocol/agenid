/**
 * The key file an operator downloads: the only copy of an agent's private key. Built and
 * saved in the browser, in one shape, so /renew, /revoke and /agents can all read a file
 * from any registration flow. Nothing here sends anything anywhere.
 */
import { hexEncode, type ClientKeyPair } from "@/lib/client-crypto";

export function buildKeyFile(keyPair: ClientKeyPair, agentId: string, keyDocument: Record<string, unknown>): string {
  return JSON.stringify(
    {
      _warning: "PRIVATE KEY. Anyone holding this can sign as this agent. AgenID does not have a copy and cannot reset it.",
      agent_id: agentId,
      key_id: keyDocument.key_id,
      key_type: "Ed25519",
      private_key_hex: hexEncode(keyPair.privateKey),
      public_key_b64u: keyPair.publicKeyB64u,
      created_at: keyDocument.created_at,
    },
    null,
    2,
  );
}

export function downloadKeyFile(agentId: string, contents: string): void {
  const url = URL.createObjectURL(new Blob([contents], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `agenid-key-${agentId.replace("agenid:", "")}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

"use client";

import { useState } from "react";
import Link from "next/link";
import { parseKeyFile, type KeyFile } from "@/components/DirectoryConsent";
import {
  checkRenewable,
  keyPairFromPrivateHex,
  signProofRenewal,
  PROOF_VALIDITY_DAYS,
  type RenewableRecord,
} from "@/lib/client-crypto";

/**
 * Proof renewal, signed in the browser.
 *
 * The key file is read in this tab; the private key signs a new ManifestProof and is
 * never uploaded. The manifest comes from the registry, so it is checked against the
 * operator's own previous signature before anything is offered for signing, and shown to
 * the operator so they can see what they are re-signing.
 */

type Loaded = { file: KeyFile; record: RenewableRecord };

type State =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "busy" }
  | { kind: "done"; agentId: string; expiresAt: string }
  | { kind: "error"; message: string };

const UNREACHABLE = "The registry could not be reached. Nothing was changed.";

/** Read the current record and confirm this key signed it. A string is a problem to show. */
async function load(file: KeyFile): Promise<Loaded | string> {
  let record: RenewableRecord;
  try {
    const res = await fetch(`/api/resolve/${encodeURIComponent(file.agent_id)}`, { cache: "no-store" });
    if (res.status === 404) return "No agent is registered under the identifier in that file.";
    if (!res.ok) return UNREACHABLE;
    record = (await res.json()) as RenewableRecord;
  } catch {
    return UNREACHABLE;
  }
  try {
    const problem = await checkRenewable(keyPairFromPrivateHex(file.private_key_hex), file.agent_id, file.key_id, record);
    return problem ?? { file, record };
  } catch {
    return "The registry's record for this agent could not be read. Nothing was signed.";
  }
}

async function submit({ file, record }: Loaded): Promise<State> {
  let proof: Record<string, unknown>;
  try {
    proof = await signProofRenewal(keyPairFromPrivateHex(file.private_key_hex), file.agent_id, file.key_id, record);
  } catch (e) {
    return { kind: "error", message: e instanceof Error ? e.message : "The proof could not be signed." };
  }
  try {
    const res = await fetch(`/api/v1/agents/${encodeURIComponent(file.agent_id)}/proof`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(proof),
    });
    const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string; expires_at?: string };
    if (!res.ok) return { kind: "error", message: body.message ?? body.error ?? `request failed (${res.status})` };
    return { kind: "done", agentId: file.agent_id, expiresAt: body.expires_at ?? String(proof.expires_at) };
  } catch {
    return { kind: "error", message: UNREACHABLE };
  }
}

export function RenewProofForm() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [state, setState] = useState<State>({ kind: "idle" });

  if (state.kind === "done") {
    return (
      <div className="card p-6" role="status">
        <h2 className="text-xl font-semibold tracking-tight">Renewed</h2>
        <p className="mt-2 text-sm text-muted">
          The registry now serves your new proof. The manifest, the identifier and the verification level are unchanged.
          Renew again before the new proof expires.
        </p>
        <p className="mt-3 break-all font-mono text-xs text-paper-dim">Expires {state.expiresAt}</p>
        <p className="mt-4 text-sm">
          <Link href={`/a/${state.agentId}`} className="text-paper underline hover:no-underline">
            Open the Verification Card
          </Link>
        </p>
      </div>
    );
  }

  const m = loaded?.record.manifest as
    | { identity?: { name?: string }; ownership?: { operator?: string }; purpose?: { summary?: string } }
    | undefined;

  return (
    <form
      className="card p-6"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!loaded || state.kind === "busy") return;
        setState({ kind: "busy" });
        setState(await submit(loaded));
      }}
    >
      <label className="block text-xs font-medium uppercase tracking-[0.08em] text-muted" htmlFor="renew-key-file">
        1. Key file
      </label>
      <input
        id="renew-key-file"
        type="file"
        accept="application/json,.json"
        className="field mt-2 w-full"
        disabled={state.kind === "loading" || state.kind === "busy"}
        onChange={async (e) => {
          setLoaded(null);
          setFileError(null);
          setState({ kind: "idle" });
          const f = e.target.files?.[0];
          if (!f) return;
          const parsed = parseKeyFile(await f.text());
          if (typeof parsed === "string") return setFileError(parsed);
          setState({ kind: "loading" });
          const result = await load(parsed);
          if (typeof result === "string") setFileError(result);
          else setLoaded(result);
          setState({ kind: "idle" });
        }}
      />
      {state.kind === "loading" && (
        <p className="mt-2 text-sm text-muted" role="status">
          Reading the current record…
        </p>
      )}
      {fileError && (
        <p className="mt-2 text-sm text-muted" role="alert">
          {fileError}
        </p>
      )}

      {loaded && (
        <>
          <h2 className="mt-6 text-xs font-medium uppercase tracking-[0.08em] text-muted">2. What you are re-signing</h2>
          <ul className="mt-2 space-y-1.5 text-sm text-paper-dim">
            <li>{m?.identity?.name}</li>
            <li>Operated by {m?.ownership?.operator}</li>
            <li>{m?.purpose?.summary}</li>
          </ul>
          <p className="mt-2 break-all font-mono text-xs text-paper-dim">{loaded.file.agent_id}</p>
          <p className="mt-2 break-all font-mono text-xs text-paper-dim">
            Current proof expires {String(loaded.record.proof.expires_at)}
          </p>
          <p className="mt-2 text-xs text-muted">
            Checked in this tab: your key signed the current proof, and this is the manifest it covers.
          </p>
        </>
      )}

      <div className="mt-6 flex flex-wrap items-center gap-4">
        <button type="submit" className="btn btn-primary" disabled={!loaded || state.kind === "busy"}>
          {state.kind === "busy" ? "Signing…" : `Renew for ${PROOF_VALIDITY_DAYS} days`}
        </button>
        {state.kind === "error" && (
          <span className="text-sm text-muted" role="alert">
            {state.message}
          </span>
        )}
      </div>
    </form>
  );
}

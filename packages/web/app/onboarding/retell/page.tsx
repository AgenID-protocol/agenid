"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { generateKeyPair, signAgentFleet, hexEncode, type ClientKeyPair, type AgentBinding } from "@/lib/client-crypto";
import { verificationRecord } from "@/lib/domain-connect";
import { fleetKeyFile, registerFleet, retellDescription, retellIdentityFunction, RETELL_AGENT_ID } from "@/lib/retell-fleet";
import { Copyable } from "@/components/IssueWizard";

/** MAX_BATCH_SIZE in /api/retell/bind. A larger fleet is registered in more than one run. */
const MAX_AGENTS = 25;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RetellAgent {
  agent_id: string;
  agent_name: string | null;
  channel: "voice" | "chat";
}

/** The manifest needs a name, and Retell does not require one. */
const displayName = (a: RetellAgent) => (a.agent_name ?? `Retell agent ${a.agent_id}`).slice(0, 200);

/**
 * The provider half of POST /api/domain/status. This wizard used to call a separate
 * /api/dns/detect, which did its own spec-literal Domain Connect discovery and so
 * disagreed with /api/domain/status about GoDaddy-hosted domains. One endpoint now.
 */
interface DnsCapabilities {
  name: string | null;
  nameservers: string[];
  domain_connect: boolean;
  domain_connect_host: string | null;
  provider_name: string | null;
  /** Non-null only when the operator can actually complete a one-click flow. */
  apply_url: string | null;
  reason: "no_domain_connect" | "no_sync_ux" | "template_unregistered" | null;
}

interface BindResult {
  level: string;
  disclosures: string[];
}

type WizardStep = 1 | 2 | 3 | 4;

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

function generateDnsToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const b64 = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `aid_${b64}`;
}

function StepIndicator({ current, label, stepNum }: { current: WizardStep; label: string; stepNum: WizardStep }) {
  const isActive = current === stepNum;
  const isDone = current > stepNum;
  return (
    <div
      className={`text-center py-2 rounded text-xs font-medium transition-all ${
        isActive
          ? "bg-mint/10 text-mint border border-mint/30"
          : isDone
            ? "bg-mint/5 text-mint/60 border border-mint/20"
            : "text-muted border border-transparent"
      }`}
    >
      {isDone ? "\u2713 " : ""}
      {stepNum}. {label}
    </div>
  );
}

function ErrorBanner({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  return (
    <div className="p-4 bg-red/10 border border-red/30 text-red rounded-lg text-sm flex justify-between items-start gap-3">
      <span>{message}</span>
      <button onClick={onDismiss} className="text-red/60 hover:text-red shrink-0" aria-label="Dismiss error">
        &times;
      </button>
    </div>
  );
}

function Spinner() {
  return (
    <svg className="animate-spin h-4 w-4 inline-block mr-2" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  );
}

/** One agent's custom function, plus a check that the address Retell will call answers. */
function RetellFunctionCard({ binding }: { binding: AgentBinding }) {
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const fn = retellIdentityFunction(window.location.origin, binding.agentId);

  async function test() {
    setBusy(true);
    try {
      const res = await fetch(`${fn.url}?retell_agent_id=${encodeURIComponent(binding.retellAgentId)}`);
      const data = (await res.json()) as { statement?: string; retell_agent_match?: string };
      setCheck(
        res.ok && data.statement && data.retell_agent_match === "match"
          ? { ok: true, text: data.statement }
          : { ok: false, text: "The identity check did not return this agent's record. Try again in a moment." },
      );
    } catch {
      setCheck({ ok: false, text: "The identity check could not be reached. Try again in a moment." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-4 rounded-lg border border-line bg-ink p-4" aria-label={binding.agentName}>
      <div>
        <h3 className="text-sm font-semibold text-paper">{binding.agentName}</h3>
        <p className="mt-1 break-all font-mono text-xs text-muted">{binding.retellAgentId}</p>
        <a href={`/a/${binding.agentId}`} className="mt-1 block break-all font-mono text-xs text-paper underline hover:no-underline">
          {binding.agentId}
        </a>
      </div>
      <Copyable label="Function name" value={fn.name} lines={1} />
      <Copyable label="Description" value={fn.description} lines={4} />
      <Copyable label="URL (method: GET, no parameters)" value={fn.url} lines={2} />
      <details>
        <summary className="cursor-pointer text-xs text-muted">Using the Retell API instead? Copy the tool as JSON</summary>
        <div className="mt-3">
          <Copyable label="general_tools entry" value={JSON.stringify(fn, null, 2)} lines={10} />
        </div>
      </details>
      <button onClick={test} disabled={busy} className="btn btn-ghost">
        {busy ? "Checking..." : "Test the identity check"}
      </button>
      {check && (
        <p role="status" className="text-sm text-paper-dim">
          {check.ok ? <>The agent will be told: &ldquo;{check.text}&rdquo;</> : check.text}
        </p>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Main wizard
// ---------------------------------------------------------------------------

export default function RetellOnboardingWizard() {
  const [step, setStep] = useState<WizardStep>(1);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  // Step 1 state
  const [apiKey, setApiKey] = useState("");
  const [workspace, setWorkspace] = useState<{ agents: RetellAgent[]; hasMore: boolean } | null>(null);
  /** Starts empty. Registration is public and cannot be deleted, so no agent is preselected. */
  const [selected, setSelected] = useState<string[]>([]);
  const agents = (workspace?.agents ?? []).filter((a) => selected.includes(a.agent_id));

  // Step 2 state
  const [domain, setDomain] = useState("");
  const [dnsToken] = useState(() => generateDnsToken());
  const [capabilities, setCapabilities] = useState<DnsCapabilities | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [dnsVerified, setDnsVerified] = useState(false);
  const [dnsCheckCount, setDnsCheckCount] = useState(0);

  // Step 3 state — client-side key custody
  const [keyPair, setKeyPair] = useState<ClientKeyPair | null>(null);
  const [bindings, setBindings] = useState<AgentBinding[] | null>(null);
  const [keySaved, setKeySaved] = useState(false);
  const [registered, setRegistered] = useState<string[]>([]);
  const [bindResult, setBindResult] = useState<BindResult | null>(null);

  /**
   * Operator attestations. These go under an Ed25519 signature and are claims
   * about the operator's real-world behavior, so they are NEVER defaulted:
   * the two booleans start `false` and the three strings start empty and are
   * required before signing. A default here would be a fabricated claim
   * carried under the operator's own signature.
   */
  const [operatorName, setOperatorName] = useState("");
  const [operatorContact, setOperatorContact] = useState("");
  const [purposeSummary, setPurposeSummary] = useState("");
  const [disclosesToUser, setDisclosesToUser] = useState(false);
  const [humanEscalation, setHumanEscalation] = useState(false);

  const attestationsComplete =
    operatorName.trim().length > 0 && EMAIL.test(operatorContact.trim()) && purposeSummary.trim().length > 0;

  // -------------------------------------------------------------------------
  // Step 1: Fetch Retell Agents
  // -------------------------------------------------------------------------
  const handleFetchAgents = useCallback(async () => {
    if (!apiKey.trim()) return;
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/retell/agents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: apiKey }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || "Failed to fetch agents");
      if (!data.agents || data.agents.length === 0) throw new Error("No agents found in this Retell workspace");
      setWorkspace({ agents: data.agents, hasMore: data.has_more === true });
      setSelected([]);
      // The key has done its one job. Nothing later in this flow needs it.
      setApiKey("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [apiKey]);

  // -------------------------------------------------------------------------
  // Step 2: DNS Detection & Verification
  // -------------------------------------------------------------------------
  const handleDetectDns = useCallback(async () => {
    if (!domain.trim()) return;
    setDetecting(true);
    setCapabilities(null);
    setError("");
    try {
      const res = await fetch("/api/domain/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ domain, token: dnsToken }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "DNS detection failed");
      setCapabilities(data.provider);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDetecting(false);
    }
  }, [domain, dnsToken]);

  const domainTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (step !== 2 || !domain.trim() || domain.length < 4) return;
    clearTimeout(domainTimerRef.current);
    domainTimerRef.current = setTimeout(handleDetectDns, 800);
    return () => clearTimeout(domainTimerRef.current);
  }, [domain, step, handleDetectDns]);

  /**
   * There is deliberately no auto-add handler here any more.
   *
   * It posted to /api/dns/auto-add, which held a Cloudflare or GoDaddy API credential
   * and wrote to the operator's DNS zone on their behalf. That route is deleted: a
   * trust vendor holding zone-edit access across its customer base is the exact thing
   * this product exists to argue against, and the architecture decision was made
   * against it in 1806e54 when /verify/domain shipped Domain Connect instead. Under
   * Domain Connect the operator authorizes the record at their own provider and AgenID
   * holds no credential at all. The one-click path for this wizard is `apply_url` from
   * /api/domain/status, which is null until the service template is registered.
   */
  const handleVerifyDns = useCallback(async () => {
    setLoading(true);
    setError("");
    setDnsCheckCount((c) => c + 1);
    try {
      const res = await fetch("/api/verify-dns", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ domain, token: dnsToken }),
      });
      const data = await res.json();
      if (data.ok && data.matched) {
        setDnsVerified(true);
        setStep(3);
      } else if (data.found && !data.matched) {
        setError(`TXT record found at ${data.host} but value does not match. Ensure the record contains: ${verificationRecord(domain, dnsToken).value}`);
      } else {
        setError(`No TXT record found at _agenid.${domain}. DNS propagation can take up to 5 minutes.`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [domain, dnsToken]);

  // -------------------------------------------------------------------------
  // Step 3: Client-side key generation, signing, then server validation
  // -------------------------------------------------------------------------
  async function handleSign() {
    if (!attestationsComplete) {
      setError("Operator name, contact email and purpose are required. They are signed claims and cannot be defaulted.");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const kp = generateKeyPair();
      const signed = await signAgentFleet(
        kp,
        agents.map((a) => ({
          agent_id: a.agent_id,
          agent_name: displayName(a),
          channel: a.channel,
          description: retellDescription(a.agent_id),
        })),
        {
          operator: operatorName.trim(),
          operatorDomain: domain,
          disclosesToUser,
          humanEscalation,
          purposeSummary: purposeSummary.trim(),
          contact: operatorContact.trim(),
        },
      );
      setKeyPair(kp);
      setBindings(signed);
      setKeySaved(false);
      setRegistered([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  function downloadKeyFile() {
    if (!keyPair || !bindings) return;
    const blob = new Blob([fleetKeyFile(keyPair, hexEncode(keyPair.privateKey), bindings)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `agenid-retell-keys-${domain}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setKeySaved(true);
  }

  async function handleRegister() {
    if (!bindings || !keySaved) return;
    setLoading(true);
    setError("");
    const result = await registerFleet(domain, bindings, registered);
    setRegistered(result.registered);
    if (result.ok) {
      setBindResult({ level: result.level, disclosures: result.disclosures });
      setStep(4);
    } else {
      setError(result.message);
    }
    setLoading(false);
  }

  function continueWithoutDns() {
    setError("");
    setStep(3);
  }

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------
  return (
    <div className="min-h-screen flex flex-col justify-between p-6 md:p-12">
      <div className="max-w-3xl mx-auto w-full space-y-8">
        {/* Header */}
        <div className="space-y-2 border-b border-line pb-6">
          <div className="flex items-center justify-between">
            <span className="font-mono text-xs tracking-widest text-mint uppercase">AgenID Protocol Operator</span>
            <span className="pill">agenid.com</span>
          </div>
          <h1 className="text-3xl font-bold tracking-tight text-paper">Register your Retell agents</h1>
          <p className="text-muted text-sm">
            Sign an AgenID manifest for each Retell agent you choose with an Ed25519 key generated in
            your browser. The result is a <strong className="text-paper">self-declaration</strong> — it records
            who signed, not that any third party checked them. Independent verification requires an
            authority-signed assertion, which this flow does not issue.
          </p>
        </div>

        {error && <ErrorBanner message={error} onDismiss={() => setError("")} />}

        {/* Wizard Card */}
        <div className="card p-6 space-y-6">
          <div className="grid grid-cols-2 gap-2 border-b border-line pb-4 sm:grid-cols-4">
            <StepIndicator current={step} stepNum={1} label="Choose Agents" />
            <StepIndicator current={step} stepNum={2} label="Domain Control" />
            <StepIndicator current={step} stepNum={3} label="Sign & Register" />
            <StepIndicator current={step} stepNum={4} label="Add to Retell" />
          </div>

          {/* ============================================================= */}
          {/* STEP 1: Retell API Key */}
          {/* ============================================================= */}
          {step === 1 && workspace && (
            <div className="space-y-4">
              <fieldset>
                <legend className="text-sm font-medium text-paper-dim">Which agents should have an AgenID?</legend>
                <p className="mt-2 text-xs text-muted">
                  Each one gets a public record with its name, its Retell agent ID and your organization. A record can be
                  revoked later but not deleted, so leave out test agents. Up to {MAX_AGENTS} at a time.
                </p>
                <div className="mt-3 max-h-72 overflow-y-auto bg-ink px-3 rounded-lg border border-line">
                  {workspace.agents.map((a) => {
                    const checked = selected.includes(a.agent_id);
                    const usable = RETELL_AGENT_ID.test(a.agent_id);
                    return (
                      <label
                        key={a.agent_id}
                        className="flex gap-3 items-start py-3 border-b border-line last:border-0 text-sm cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={checked}
                          disabled={!usable || (!checked && selected.length >= MAX_AGENTS)}
                          onChange={() =>
                            setSelected((ids) => (checked ? ids.filter((id) => id !== a.agent_id) : [...ids, a.agent_id]))
                          }
                        />
                        <span className="min-w-0">
                          <span className="text-paper">{displayName(a)}</span>
                          <span className="block break-all font-mono text-xs text-muted">
                            {a.agent_id} &middot; {a.channel}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
                {workspace.hasMore && (
                  <p className="mt-2 text-xs text-muted">
                    This workspace has more agents than Retell returns at once. Only the first {workspace.agents.length} are shown.
                  </p>
                )}
              </fieldset>
              <button onClick={() => setStep(2)} disabled={selected.length === 0} className="btn btn-primary w-full">
                {selected.length === 0
                  ? "Choose at least one agent"
                  : `Continue with ${selected.length} agent${selected.length !== 1 ? "s" : ""}`}
              </button>
            </div>
          )}

          {step === 1 && !workspace && (
            <div className="space-y-4">
              <div>
                <label htmlFor="apiKey" className="block text-sm font-medium text-paper-dim mb-2">
                  Retell API Key
                </label>
                <input
                  id="apiKey"
                  type="password"
                  placeholder="key_..."
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleFetchAgents()}
                  autoComplete="off"
                  className="field font-mono"
                />
                <p className="mt-2 text-xs text-muted">
                  Your API key is used for a single read-only call and is never stored.
                </p>
              </div>

              <button
                onClick={handleFetchAgents}
                disabled={loading || !apiKey.trim()}
                className="btn btn-primary w-full"
              >
                {loading ? <><Spinner /> Fetching Workspace Agents...</> : "Fetch Retell Workspace Agents"}
              </button>
            </div>
          )}

          {/* ============================================================= */}
          {/* STEP 2: DNS Verification */}
          {/* ============================================================= */}
          {step === 2 && (
            <div className="space-y-5">
              <div className="p-3 rounded-lg border border-mint/20 bg-mint-deep/30 text-xs font-mono text-mint/80">
                {agents.length} agent{agents.length !== 1 ? "s" : ""} chosen &middot;{" "}
                {agents.map(displayName).join(", ")}
              </div>

              <div>
                <label htmlFor="domain" className="block text-sm font-medium text-paper-dim mb-2">
                  Organization Domain
                </label>
                <input
                  id="domain"
                  type="text"
                  placeholder="example.com"
                  value={domain}
                  onChange={(e) => {
                    setDomain(e.target.value.toLowerCase().trim());
                    setDnsVerified(false);
                    setCapabilities(null);
                  }}
                  className="field font-mono"
                />
              </div>

              {detecting && (
                <div className="text-xs text-muted flex items-center gap-2">
                  <Spinner /> Detecting DNS provider...
                </div>
              )}

              {capabilities && !detecting && (
                <div className="space-y-3">
                  {/*
                    The one-click button renders only when the operator can actually
                    complete the flow at their own provider. `apply_url` is non-null
                    only once AgenID's Domain Connect service template is registered
                    with providers; until then this is deliberately absent rather than
                    a link that 404s on someone else's dashboard, where we cannot fix
                    it or even see it.
                  */}
                  {capabilities.apply_url && (
                    <a
                      href={capabilities.apply_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-primary w-full"
                    >
                      Add the record at {capabilities.provider_name ?? "your DNS provider"}
                    </a>
                  )}

                  <div className="text-xs text-muted space-y-1">
                    <div>Nameservers: {capabilities.nameservers.slice(0, 2).join(", ") || "unknown"}</div>
                    <div className="flex gap-2 flex-wrap">
                      {capabilities.name && <span className="pill pill-ok">{capabilities.name}</span>}
                      {capabilities.domain_connect && !capabilities.apply_url && (
                        <span className="pill" title="Your provider supports Domain Connect. AgenID's service template is not registered with providers yet, so add the record manually for now.">
                          Domain Connect detected &middot; manual setup for now
                        </span>
                      )}
                      {!capabilities.name && !capabilities.domain_connect && (
                        <span className="pill">Manual setup required</span>
                      )}
                    </div>
                  </div>
                </div>
              )}

              <div className="bg-ink border border-line rounded-lg p-4 space-y-2 text-xs font-mono">
                <div className="text-muted border-b border-line pb-2 flex justify-between">
                  <span>Record Type: <strong className="text-paper">TXT</strong></span>
                  <span>Host: <strong className="text-paper">_agenid</strong></span>
                </div>
                {/* One builder, shared with the server and with /verify/domain. */}
                <div className="text-mint break-all pt-1 select-all cursor-text">
                  {verificationRecord(domain, dnsToken).value}
                </div>
                <button
                  onClick={() => navigator.clipboard.writeText(verificationRecord(domain, dnsToken).value)}
                  className="text-muted hover:text-paper transition text-xs uppercase tracking-wider"
                >
                  Copy to clipboard
                </button>
              </div>

              <button
                onClick={handleVerifyDns}
                disabled={loading || !domain.trim()}
                className="btn btn-primary w-full"
              >
                {loading ? (
                  <><Spinner /> Checking DNS Records...</>
                ) : dnsCheckCount > 0 ? (
                  "Re-check DNS Record"
                ) : (
                  "Verify DNS Record"
                )}
              </button>

              <button
                onClick={continueWithoutDns}
                disabled={loading || !HOSTNAME.test(domain)}
                className="btn btn-ghost w-full"
              >
                Continue without checking
              </button>
              <p className="text-xs text-muted text-center">
                The check confirms to you that the record is live. It does not change the level your agents get.
              </p>

              {dnsCheckCount > 0 && !dnsVerified && (
                <p className="text-xs text-muted text-center">
                  DNS propagation can take 30 seconds to 5 minutes. Try again shortly.
                </p>
              )}
            </div>
          )}

          {/* ============================================================= */}
          {/* STEP 3: Client-side signing & server registration */}
          {/* ============================================================= */}
          {step === 3 && (
            <div className="space-y-6">
              {bindings ? (
                <div className="space-y-5">
                  <div>
                    <h2 className="text-lg font-semibold">Save your key file, then register</h2>
                    <p className="mt-2 text-sm text-muted">
                      {bindings.length} agent{bindings.length !== 1 ? "s are" : " is"} signed and nothing has been sent yet.
                      The key file is the only way to renew or revoke these identities later.{" "}
                      <span className="text-paper">AgenID does not have a copy and cannot reset it.</span>
                    </p>
                  </div>
                  <button onClick={downloadKeyFile} className={`btn w-full ${keySaved ? "btn-ghost" : "btn-primary"}`}>
                    {keySaved ? "Download key file again" : "Download key file"}
                  </button>
                  <button
                    onClick={handleRegister}
                    disabled={loading || !keySaved}
                    className={`btn w-full ${keySaved ? "btn-primary" : "btn-ghost"}`}
                  >
                    {loading ? (
                      <><Spinner /> Registering...</>
                    ) : (
                      `Register ${bindings.length} agent${bindings.length !== 1 ? "s" : ""} publicly`
                    )}
                  </button>
                  {registered.length > 0 && (
                    <p className="text-xs text-muted" role="status">
                      {registered.length} of {bindings.length} registered. Trying again continues with the rest.
                    </p>
                  )}
                  {registered.length === 0 && !loading && (
                    <button
                      onClick={() => {
                        setBindings(null);
                        setKeyPair(null);
                        setKeySaved(false);
                        setError("");
                      }}
                      className="text-xs text-muted underline hover:text-paper"
                    >
                      Change the details and sign again
                    </button>
                  )}
                </div>
              ) : (
                <div className="space-y-5">
                  <div className="flex items-center gap-2 text-sm">
                    <span className="pill">{dnsVerified ? "TXT record found" : "Domain control not checked"}</span>
                    <span className="text-muted font-mono text-xs">{domain}</span>
                  </div>
                  <p className="text-xs text-muted -mt-3">
                    {dnsVerified
                      ? `The TXT record shows you control ${domain}. It is evidence an authority would weigh, not a verification level.`
                      : `Your agents will state that they are operated from ${domain}. That is your own statement until an authority checks it.`}
                  </p>

                  <div className="space-y-2">
                    <div className="text-sm font-medium text-paper-dim">
                      Agents Ready for Signing ({agents.length})
                    </div>
                    <div className="max-h-40 overflow-y-auto space-y-1 bg-ink p-3 rounded-lg border border-line text-xs font-mono">
                      {agents.map((a, i) => (
                        <div key={i} className="flex justify-between py-1 border-b border-line last:border-0 text-muted">
                          <span className="text-paper">{displayName(a)}</span>
                          <span>{a.agent_id}</span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/*
                    Operator attestations. Every field here is signed, so nothing is
                    pre-filled and the two booleans start unchecked. See the standing
                    rule: never default a disclosure attestation.
                  */}
                  <div className="space-y-3 p-4 rounded-lg border border-line bg-ink">
                    <div className="text-sm font-medium text-paper-dim">Your attestations</div>
                    <p className="text-xs text-muted">
                      These become part of each signed manifest. Only state what is true of your agents — a
                      signature over a false claim is worse than no signature.
                    </p>

                    <div>
                      <label htmlFor="operatorName" className="block text-xs text-paper/70 mb-1">
                        Operator legal name
                      </label>
                      <input
                        id="operatorName"
                        type="text"
                        value={operatorName}
                        onChange={(e) => setOperatorName(e.target.value)}
                        placeholder="Acme Corporation"
                        className="field "
                      />
                    </div>

                    <div>
                      <label htmlFor="operatorContact" className="block text-xs text-paper/70 mb-1">
                        Contact email for identity questions (public)
                      </label>
                      <input
                        id="operatorContact"
                        type="email"
                        value={operatorContact}
                        onChange={(e) => setOperatorContact(e.target.value)}
                        placeholder="ops@acme.com"
                        className="field font-mono "
                      />
                    </div>

                    <div>
                      <label htmlFor="purposeSummary" className="block text-xs text-paper/70 mb-1">
                        What these agents do
                      </label>
                      <textarea
                        id="purposeSummary"
                        value={purposeSummary}
                        onChange={(e) => setPurposeSummary(e.target.value)}
                        rows={2}
                        placeholder="Inbound support calls for Acme's retail customers."
                        className="field "
                      />
                    </div>

                    <label className="flex gap-2 items-start text-xs text-paper/70 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={disclosesToUser}
                        onChange={(e) => setDisclosesToUser(e.target.checked)}
                        className="mt-1"
                      />
                      <span>
                        These agents tell the person they are speaking with that they are an AI.
                        <span className="block text-muted">Leave unchecked if they do not, or if you are unsure.</span>
                      </span>
                    </label>

                    <label className="flex gap-2 items-start text-xs text-paper/70 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={humanEscalation}
                        onChange={(e) => setHumanEscalation(e.target.checked)}
                        className="mt-1"
                      />
                      <span>
                        A person can reach a human from these agents.
                        <span className="block text-muted">Leave unchecked if they cannot, or if you are unsure.</span>
                      </span>
                    </label>
                  </div>

                  <div className="p-3 rounded-lg border border-line bg-ink text-xs text-muted space-y-1">
                    <div className="text-paper-dim font-medium">What happens next:</div>
                    <div>1. A signing key is generated <strong className="text-paper">in your browser</strong> and signs each manifest there</div>
                    <div>2. You save the key file. AgenID never has a copy</div>
                    <div>3. Only <strong className="text-paper">public material</strong> (manifests, proofs, public key) is sent for registration</div>
                  </div>

                  <button
                    onClick={handleSign}
                    disabled={loading || !attestationsComplete}
                    className="btn btn-primary w-full"
                  >
                    {loading ? (
                      <><Spinner /> Signing in your browser...</>
                    ) : (
                      `Sign ${agents.length} agent${agents.length !== 1 ? "s" : ""}`
                    )}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ============================================================= */}
          {/* STEP 4: Connect each identity back to its Retell agent */}
          {/* ============================================================= */}
          {step === 4 && bindResult && bindings && (
            <div className="space-y-6">
              {/*
                The registration level renders AMBER, never emerald. Verified Emerald is
                reserved for third-party-verified state; L1 is a self-declaration. The SVG
                badge, badge.js, /issue and the Verification Card all agree on this — if
                this panel used emerald, the same identity would read as verified here and
                unverified everywhere else in the product.

                The level is taken from the server response, never asserted by this
                component: a presentation layer must not decide what trust state a record
                is in. (It read a hardcoded "DECLARED" while the route returned something
                else, which is exactly the drift this rule exists to stop.)
              */}
              <div className="relative bg-amber/10 border border-amber/40 p-6 rounded-xl text-center space-y-3 overflow-hidden">
                <div className="text-amber text-2xl font-bold tracking-tight">{bindResult.level}</div>
                <div className="font-mono text-xs text-amber/70">{domain}</div>
                <div className="text-xs text-paper/60">
                  {bindings.length} agent{bindings.length !== 1 ? "s" : ""} registered
                </div>
                <div className="text-xs text-paper/50">
                  Self-declared. No third party has checked these claims.
                </div>
              </div>

              <div>
                <h2 className="text-lg font-semibold">Add the identity check to each agent in Retell</h2>
                <p className="mt-2 text-sm text-muted">
                  With this function, an agent that is asked who runs it answers from its AgenID record. In the Retell
                  dashboard, open the agent, add a custom function, and copy in these settings. AgenID does not change
                  your Retell agents for you.
                </p>
              </div>

              {bindings.map((b) => (
                <RetellFunctionCard key={b.agentId} binding={b} />
              ))}

              <p className="text-xs text-muted">
                These signatures expire on {String((bindings[0]!.proof as { expires_at?: unknown }).expires_at).slice(0, 10)}.
Renew each one before then at{" "}
                <a href="/renew" className="text-paper underline hover:no-underline">/renew</a>, using the key file you saved.
              </p>

              <div className="text-xs text-muted leading-relaxed space-y-1">
                {bindResult.disclosures.map((d) => (
                  <p key={d}>{d}</p>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* What this flow sends, and what it does not */}
        <div className="card p-4 text-xs text-muted space-y-1">
          <div className="font-semibold text-paper-dim">Key custody and what gets sent</div>
          <div>
            Your Ed25519 keypair is generated in this browser tab using{" "}
            <span className="font-mono">@noble/curves</span> and the private key is never transmitted. The only
            things sent to AgenID are the signed manifests, their proofs, and your public key — plus your Retell
            API key, used for one read-only call to list your agents and not stored. This flow never reads your
            system prompts, model configuration, or Retell billing data, because it never asks Retell for them.
          </div>
        </div>
      </div>

      <footer className="mt-12 text-center text-xs text-muted/50 border-t border-line pt-6">
        &copy; 2026 AI Venture Holdings LLC. All rights reserved.
      </footer>
    </div>
  );
}

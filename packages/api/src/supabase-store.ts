/**
 * Durable RegistryStore backed by Supabase Postgres (packages/api/supabase/migrations/0001_registry_store.sql).
 * Implements the exact same storage-independent interface as MemoryStore (store.ts) —
 * the spec never assumes a particular backend; this is one pluggable implementation of it.
 *
 * Writes use the Supabase service role key server-side only. This client must never be
 * constructed with an anon/publishable key, and must never run in a browser context.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { KeyDocument, Manifest, ManifestProof, Revocation, VerificationAssertion } from "@agenid/core";
import type { AgentRecord, LedgerEvent, RegisterAgentInput, RegisterAgentResult, RegistryStore, RenewProofInput, RenewProofResult, RevokeAgentInput } from "./store.js";

interface AgentRow {
  agent_id: string;
  manifest: Manifest;
  manifest_digest: string;
  proof: ManifestProof;
  status: AgentRecord["status"];
  registered_at: string;
  updated_at: string;
}
interface KeyRow {
  key_id: string;
  document: KeyDocument;
}
interface AssertionRow {
  assertion_id: string;
  subject: string;
  document: VerificationAssertion;
}
interface EventRow {
  event_id: string;
  agent_id: string;
  type: LedgerEvent["type"];
  occurred_at: string;
  detail_ref: Record<string, string>;
}

/**
 * Postgres renders a `timestamptz` as `2026-09-15T04:43:37.488+00:00`, but the protocol's
 * `Rfc3339Utc` requires the `Z` form and MemoryStore round-trips whatever was written
 * (`...488Z`). Left alone, the same agent's `registered_at` has two different shapes
 * depending on which store is behind the registry — which quietly breaks the storage
 * independence the RegistryStore seam exists to provide, and would fail any consumer that
 * schema-validates the field.
 *
 * Both forms parse to the same instant, so this is a pure serialization normalization: it
 * cannot change a timestamp, only how it is spelled.
 */
function toUtcZ(ts: string): string {
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? ts : new Date(ms).toISOString();
}

function toAgentRecord(row: AgentRow): AgentRecord {
  return {
    agent_id: row.agent_id,
    manifest: row.manifest,
    manifest_digest: row.manifest_digest,
    proof: row.proof,
    status: row.status,
    registered_at: toUtcZ(row.registered_at),
    updated_at: toUtcZ(row.updated_at),
  };
}

/** Postgres error code for a unique-violation (used by createAgent's atomic-insert check, spec §2). */
const PG_UNIQUE_VIOLATION = "23505";

/**
 * AgenID never uses Supabase Realtime — the registry is request/response only.
 * But `createClient` constructs a RealtimeClient eagerly, and that probes for a
 * global `WebSocket`, which does not exist before Node 22. So merely *building*
 * a store threw `Node.js detected but native WebSocket not found` on Node 20 —
 * a runtime this package's `engines` field claims to support, and one third of
 * the CI matrix. Supplying a transport short-circuits the probe. It is never
 * constructed, because no realtime channel is ever opened; if one ever is, this
 * throws loudly rather than silently opening a socket nobody asked for.
 */
class RealtimeUnused {
  constructor() {
    throw new Error("AgenID does not use Supabase Realtime; no channel should be opened.");
  }
}

export class SupabaseStore implements RegistryStore {
  private client: SupabaseClient;

  constructor(opts: { url: string; serviceRoleKey: string }) {
    this.client = createClient(opts.url, opts.serviceRoleKey, {
      auth: { persistSession: false },
      realtime: { transport: RealtimeUnused as never },
    });
  }

  async getAgent(agentId: string): Promise<AgentRecord | null> {
    const { data, error } = await this.client.from("agents").select("*").eq("agent_id", agentId).maybeSingle();
    if (error) throw new Error(`SupabaseStore.getAgent: ${error.message}`);
    return data ? toAgentRecord(data as AgentRow) : null;
  }

  /**
   * One RPC, one transaction (migration 0007, `register_agent`). PostgREST runs each
   * table call in its own transaction, so the four separate writes this replaces could
   * stop after the agent row and leave it without its key or its ledger events.
   */
  async registerAgent({ record, keyDocument, events }: RegisterAgentInput): Promise<RegisterAgentResult> {
    const { data, error } = await this.client.rpc("register_agent", {
      p_agent: this.agentRow(record),
      p_key_id: keyDocument.key_id,
      p_key: keyDocument,
      p_events: events.map((e) => ({
        event_id: e.event_id,
        agent_id: e.agent_id,
        type: e.type,
        occurred_at: e.occurred_at,
        detail_ref: e.detail_ref,
      }) satisfies EventRow),
    });
    if (error) throw new Error(`SupabaseStore.registerAgent: ${error.message}`);
    if (data === "registered" || data === "agent_exists" || data === "key_conflict") return data;
    throw new Error(`SupabaseStore.registerAgent: unexpected result ${JSON.stringify(data)}`);
  }

  async putAgent(record: AgentRecord): Promise<void> {
    const { error } = await this.client.from("agents").upsert(this.agentRow(record));
    if (error) throw new Error(`SupabaseStore.putAgent: ${error.message}`);
  }

  async createAgent(record: AgentRecord): Promise<boolean> {
    const { error } = await this.client.from("agents").insert(this.agentRow(record));
    if (!error) return true;
    if (error.code === PG_UNIQUE_VIOLATION) return false; // agent_id already exists — spec §2 uniqueness
    throw new Error(`SupabaseStore.createAgent: ${error.message}`);
  }

  private agentRow(record: AgentRecord): AgentRow {
    return {
      agent_id: record.agent_id,
      manifest: record.manifest,
      manifest_digest: record.manifest_digest,
      proof: record.proof,
      status: record.status,
      registered_at: record.registered_at,
      updated_at: record.updated_at,
    };
  }

  async getKey(keyId: string): Promise<KeyDocument | null> {
    const { data, error } = await this.client.from("keys").select("document").eq("key_id", keyId).maybeSingle();
    if (error) throw new Error(`SupabaseStore.getKey: ${error.message}`);
    return data ? (data as KeyRow).document : null;
  }

  async putKey(doc: KeyDocument): Promise<void> {
    const { error } = await this.client.from("keys").upsert({ key_id: doc.key_id, document: doc } satisfies KeyRow);
    if (error) throw new Error(`SupabaseStore.putKey: ${error.message}`);
  }

  async getAssertion(assertionId: string): Promise<VerificationAssertion | null> {
    const { data, error } = await this.client.from("assertions").select("document").eq("assertion_id", assertionId).maybeSingle();
    if (error) throw new Error(`SupabaseStore.getAssertion: ${error.message}`);
    return data ? (data as AssertionRow).document : null;
  }

  async putAssertion(a: VerificationAssertion): Promise<void> {
    const { error } = await this.client
      .from("assertions")
      .upsert({ assertion_id: a.assertion_id, subject: a.subject, level: a.level, key_id: a.key_id, document: a, verified_at: a.verified_at });
    if (error) throw new Error(`SupabaseStore.putAssertion: ${error.message}`);
  }

  async listAssertionsForSubject(subject: string): Promise<VerificationAssertion[]> {
    const { data, error } = await this.client
      .from("assertions")
      .select("document")
      .eq("subject", subject)
      .order("verified_at", { ascending: true });
    if (error) throw new Error(`SupabaseStore.listAssertionsForSubject: ${error.message}`);
    return (data as AssertionRow[] | null)?.map((r) => r.document) ?? [];
  }

  async appendEvent(e: LedgerEvent): Promise<void> {
    const { error } = await this.client.from("events").insert({
      event_id: e.event_id,
      agent_id: e.agent_id,
      type: e.type,
      occurred_at: e.occurred_at,
      detail_ref: e.detail_ref,
    } satisfies EventRow);
    if (error) throw new Error(`SupabaseStore.appendEvent: ${error.message}`);
  }

  /**
   * The second occurrence of the timestamptz-shape divergence fixed in `toAgentRecord`.
   *
   * `keys` and `assertions` are immune to it because their read paths return the jsonb
   * `document`, which round-trips byte-for-byte what was written (the `assertions.verified_at`
   * timestamptz column exists only to ORDER BY and is never returned). `events` is the
   * exception: `occurred_at` is a real timestamptz column and this method returns the row
   * itself, so Postgres's `+00:00` rendering reached callers while MemoryStore returned `Z`.
   *
   * Columns are also named explicitly rather than `select("*")`: the row IS the returned
   * `LedgerEvent`, so any column added to this table later would silently become a member
   * of a protocol object.
   */
  async listEvents(agentId: string): Promise<LedgerEvent[]> {
    const { data, error } = await this.client
      .from("events")
      .select("event_id, agent_id, type, occurred_at, detail_ref")
      .eq("agent_id", agentId)
      .order("occurred_at", { ascending: true });
    if (error) throw new Error(`SupabaseStore.listEvents: ${error.message}`);
    return ((data as EventRow[] | null) ?? []).map((e) => ({ ...e, occurred_at: toUtcZ(e.occurred_at) }));
  }

  /**
   * One call to `revoke_agent` (migration 0006), which stores the revocation, flips the
   * status and appends the ledger event inside a single Postgres transaction. Done as a
   * function rather than three PostgREST writes because PostgREST has no multi-statement
   * transaction. `registerAgent` works the same way.
   */
  async revokeAgent(input: RevokeAgentInput): Promise<"revoked" | "already_revoked" | "not_found"> {
    const { data, error } = await this.client.rpc("revoke_agent", {
      p_agent_id: input.agent_id,
      p_revocation_id: input.revocation.revocation_id,
      p_document: input.revocation,
      p_revoked_at: input.revocation.revoked_at,
      p_recorded_at: input.recorded_at,
      p_event_id: input.event_id,
      p_detail_ref: input.detail_ref,
    });
    if (error) throw new Error(`SupabaseStore.revokeAgent: ${error.message}`);
    if (data === "revoked" || data === "already_revoked" || data === "not_found") return data;
    throw new Error(`SupabaseStore.revokeAgent: unexpected result ${JSON.stringify(data).slice(0, 60)}`);
  }

  /** One RPC, one transaction (migration 0008, `renew_proof`), like revokeAgent. */
  async renewProof(input: RenewProofInput): Promise<RenewProofResult> {
    const { data, error } = await this.client.rpc("renew_proof", {
      p_agent_id: input.agent_id,
      p_proof: input.proof,
      p_previous_signature: input.previous_signature,
      p_recorded_at: input.recorded_at,
      p_event_id: input.event_id,
      p_detail_ref: input.detail_ref,
    });
    if (error) throw new Error(`SupabaseStore.renewProof: ${error.message}`);
    if (data === "renewed" || data === "proof_changed" || data === "revoked" || data === "not_found") return data;
    throw new Error(`SupabaseStore.renewProof: unexpected result ${JSON.stringify(data)}`);
  }

  async getAgentRevocation(agentId: string): Promise<Revocation | null> {
    const { data, error } = await this.client
      .from("revocations")
      .select("document")
      .eq("revokes_type", "agent")
      .eq("revokes", agentId)
      .maybeSingle();
    if (error) throw new Error(`SupabaseStore.getAgentRevocation: ${error.message}`);
    return data ? (data as { document: Revocation }).document : null;
  }
}

/** Reads SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY. Returns null (not a thrown error) when either is unset,
 * so callers can fall back to MemoryStore for local dev/tests without Supabase configured. */
export function supabaseStoreFromEnv(env: NodeJS.ProcessEnv = process.env): SupabaseStore | null {
  const url = env.SUPABASE_URL;
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) return null;
  return new SupabaseStore({ url, serviceRoleKey });
}

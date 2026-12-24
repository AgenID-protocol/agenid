-- AgenID — atomic registration.
--
-- A registration writes four things: the agent row, its key document, and two ledger
-- events (`key.published`, `agent.registered`). They were four PostgREST calls, each its
-- own transaction, so a failure after the first left an agent that resolved with no key
-- or no ledger entry saying how it was registered. Production had no such agent when
-- this was applied (8 agents, all four writes present for each, 2026-12-23); this closes
-- the window rather than repairing damage.
--
-- register_agent does all four in one transaction and returns one of:
--   'key_conflict'  a different key document is already published under this key_id
--   'agent_exists'  the agent_id is already registered (spec §2 uniqueness)
--   'registered'    everything was written
-- The two refusals write nothing. Any error rolls back every write.
--
-- CONCURRENCY. Two registrations naming the same new key_id with different documents
-- would both see no key and both insert. A transaction-scoped advisory lock on the
-- key_id serializes them, so the second sees the first's key and returns 'key_conflict'.
-- The agent_id needs no lock: the primary key makes the insert itself the check.
--
-- SECURITY. SECURITY INVOKER (the default): the caller's rights apply, and only the
-- service role can write these tables. EXECUTE is revoked from PUBLIC, anon and
-- authenticated so the function is not reachable at /rest/v1/rpc/ with the publishable key.
--
-- Reversible: `drop function public.register_agent(jsonb, text, jsonb, jsonb)`. Nothing
-- else changes; the tables are untouched.

create or replace function public.register_agent(
  p_agent  jsonb,
  p_key_id text,
  p_key    jsonb,
  p_events jsonb
) returns text
language plpgsql
set search_path = public
as $$
declare
  v_existing jsonb;
  v_inserted int;
begin
  perform pg_advisory_xact_lock(hashtextextended('agenid:key:' || p_key_id, 0));

  select document into v_existing from public.keys where key_id = p_key_id;
  if found and v_existing is distinct from p_key then
    return 'key_conflict';
  end if;

  insert into public.agents (agent_id, manifest, manifest_digest, proof, status, registered_at, updated_at)
  values (
    p_agent->>'agent_id',
    p_agent->'manifest',
    p_agent->>'manifest_digest',
    p_agent->'proof',
    p_agent->>'status',
    (p_agent->>'registered_at')::timestamptz,
    (p_agent->>'updated_at')::timestamptz
  )
  on conflict (agent_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    return 'agent_exists';
  end if;

  if v_existing is null then
    insert into public.keys (key_id, document) values (p_key_id, p_key);
  end if;

  insert into public.events (event_id, agent_id, type, occurred_at, detail_ref)
  select e.event_id, e.agent_id, e.type, e.occurred_at, coalesce(e.detail_ref, '{}'::jsonb)
  from jsonb_to_recordset(p_events) as e(event_id text, agent_id text, type text, occurred_at timestamptz, detail_ref jsonb);

  return 'registered';
end;
$$;

revoke all on function public.register_agent(jsonb, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.register_agent(jsonb, text, jsonb, jsonb) to service_role;

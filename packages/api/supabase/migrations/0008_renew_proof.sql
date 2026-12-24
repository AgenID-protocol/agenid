-- AgenID — operator-signed proof renewal.
--
-- Every ManifestProof expires. Spec v1.1.1 §9.6 has re-attestation issue a new signed
-- object rather than mutate the old one; this is the one write that puts the new object
-- in place. No table or column changes: `agents.proof` already holds the current proof.
--
-- WHY A FUNCTION. PostgREST cannot run several statements in one transaction. Replacing
-- the proof without its ledger event (or the reverse) would leave the public record
-- unable to say when, or that, the proof changed.
--
-- WHY p_previous_signature. The caller checked the new proof against the proof it read.
-- If another renewal, or a revocation, landed in between, that check no longer holds. The
-- row is locked and compared, so a stale caller writes nothing.
--
-- SECURITY. SECURITY INVOKER (the default): it runs with the caller's rights, and only
-- the service role can write these tables. EXECUTE is still revoked from PUBLIC so the
-- function is not even reachable at /rest/v1/rpc/ with the publishable key.
--
-- Reversible: `drop function public.renew_proof(...)`. Proofs already renewed stay.

create or replace function public.renew_proof(
  p_agent_id           text,
  p_proof              jsonb,
  p_previous_signature text,
  p_recorded_at        timestamptz,
  p_event_id           text,
  p_detail_ref         jsonb
) returns text
language plpgsql
set search_path = public
as $$
declare
  v_status    text;
  v_signature text;
begin
  select status, proof->>'signature' into v_status, v_signature
  from public.agents where agent_id = p_agent_id for update;
  if not found then
    return 'not_found';
  end if;
  if v_status = 'REVOKED' then
    return 'revoked';
  end if;
  if v_signature is distinct from p_previous_signature then
    return 'proof_changed';
  end if;

  update public.agents set proof = p_proof, updated_at = p_recorded_at where agent_id = p_agent_id;

  insert into public.events (event_id, agent_id, type, occurred_at, detail_ref)
  values (p_event_id, p_agent_id, 'proof.renewed', p_recorded_at, p_detail_ref);

  return 'renewed';
end;
$$;

revoke all on function public.renew_proof(text, jsonb, text, timestamptz, text, jsonb) from public, anon, authenticated;
grant execute on function public.renew_proof(text, jsonb, text, timestamptz, text, jsonb) to service_role;

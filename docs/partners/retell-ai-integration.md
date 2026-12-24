# Attaching AgenID Identity to a Retell AI Agent

**Status: development.** This is an integration hosted on agenid.com, not a package: there is no `@agenid/adapter-retell` and nothing to install. It is built against Retell's documented API and tested against responses of that shape. AgenID has not yet run it against a live Retell workspace. It is AgenID's own work; Retell has not reviewed or endorsed it.

It does three things: registers the Retell agents you choose, gives each one a function that answers "who are you?" from its AgenID record, and lets your backend check that a call came from the Retell agent that identity names.

## What you need

- A Retell API key that can list agents. It is sent to AgenID for one read-only call and is not stored.
- The domain your organization operates from.
- Somewhere safe for a private key file. You need it to renew or revoke an identity later.

## Register your agents

Open [agenid.com/onboarding/retell](https://www.agenid.com/onboarding/retell).

1. **Choose agents.** AgenID lists the agents in your workspace. None is preselected, because a registration is public and can be revoked but not deleted.
2. **Enter your domain.** You can publish a DNS TXT record and check it here, or continue without. The check does not change the level your agents get.
3. **Sign and register.** You state who operates the agents, what they do, whether they tell people they are an AI, and whether a person can reach a human. Your browser generates an Ed25519 key and signs one manifest per agent. Download the key file, then register. AgenID receives the manifests, the proofs and the public key, never the private key.

Each agent gets a permanent `agenid:<ULID>` at `L1_REGISTERED`: your own signed statement, not a check by anyone else. Levels above L1 cannot be issued yet.

The signed manifest's `identity.description` is set to `Retell agent ID: <id>`. That is a convention of this integration, not part of the protocol. It ties the identity to one Retell agent under your signature, and it is public.

## Let the agent answer for itself

Add a [custom function](https://docs.retellai.com/build/single-multi-prompt/custom-function) to the agent in Retell. The last step of the flow above shows the settings filled in for each agent:

```json
{
  "type": "custom",
  "name": "check_agenid_identity",
  "description": "Looks up this agent's public AgenID identity record. ...",
  "url": "https://www.agenid.com/api/retell/identity/agenid:01J8Z3K3F2QZ9X6V7R4T8N2W5Y",
  "method": "GET",
  "speak_during_execution": true,
  "speak_after_execution": true,
  "timeout_ms": 10000
}
```

Keep the method as `GET`. For `POST`, Retell sends the call object with the function call, and that includes the transcript. AgenID does not need it.

The response carries a `statement` written to be spoken:

```json
{
  "agent_id": "agenid:01J8Z3K3F2QZ9X6V7R4T8N2W5Y",
  "status": "ACTIVE",
  "level": "L1_REGISTERED",
  "verified": false,
  "name": "Front Desk",
  "operator": "Acme Health, Inc.",
  "operator_domain": "acmehealth.com",
  "statement": "This agent is registered with AgenID as \"Front Desk\". Acme Health, Inc., at acmehealth.com, signed a statement that it operates this agent. That is the operator's own statement and has not been independently verified. The public record is on agenid.com.",
  "card_url": "https://www.agenid.com/a/agenid:01J8Z3K3F2QZ9X6V7R4T8N2W5Y"
}
```

An agent built on your own LLM can call the same address from your server.

## Check a call from your backend

A copied function would let a different agent read out your agent's identity. Your backend can catch that, because Retell's webhooks carry the `agent_id` of the agent that took the call.

1. Verify the `x-retell-signature` header with Retell's SDK, as described in the [webhook overview](https://docs.retellai.com/features/webhook-overview). That shows the event came from Retell.
2. Pass the event's `call.agent_id` to AgenID: `GET /api/retell/identity/{agenid}?retell_agent_id={call.agent_id}`.
3. Read `retell_agent_match`:

| Value | Meaning |
|---|---|
| `match` | The signed manifest names this Retell agent |
| `mismatch` | The signed manifest names a different Retell agent |
| `not_declared` | The identity was registered another way and names no Retell agent |

Check `status` and `level` as well: a match on a revoked identity is still revoked. An `agent_id` that did not come from a verified webhook proves nothing here.

To check the cryptography yourself instead of trusting AgenID's answer, fetch the full envelope from `/api/resolve/{agenid}` and verify it as described in the [onboarding guide](https://www.agenid.com/docs/onboarding).

## Limits

- **The spoken answer describes a registration, not the voice on the line.** The agent reads out its own record. A caller who needs more should look the identifier up on agenid.com.
- **Proofs expire after 90 days.** Renew each agent at [agenid.com/renew](https://www.agenid.com/renew) with your key file. If you do not, the identity reports that the operator's statement has expired.
- **AgenID does not change your Retell agents.** You add the function yourself, to each agent.
- **Changing an agent in Retell does not change its AgenID record.** Neither side is notified.
- **It is not a compliance check.** Rules on telling people they are talking to an AI, such as EU AI Act Article 50, depend on what the agent does on the call.

## References

- [Retell AI: List Agents](https://docs.retellai.com/api-references/list-agents)
- [Retell AI: Custom Function](https://docs.retellai.com/build/single-multi-prompt/custom-function)
- [Retell AI: Webhook Overview](https://docs.retellai.com/features/webhook-overview)
- [AgenID API reference](https://github.com/AgenID-protocol/agenid/blob/main/docs/api.md)
- [AgenID Protocol Specification](https://github.com/AgenID-protocol/spec)

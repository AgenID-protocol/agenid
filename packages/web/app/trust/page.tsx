import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";
import Link from "next/link";
import { TwoPathDiagram } from "@/components/Diagrams";
import { Breadcrumbs } from "@/components/ui/Breadcrumbs";
import { Toc } from "@/components/ui/Toc";

export const metadata: Metadata = pageMetadata({
  title: "Trust Center: Security, Keys & Verification Methodology",
  description:
    "AgenID's protocol, cryptography, key management and verification methodology, including what is not complete yet, disclosed plainly rather than marketed over.",
  path: "/trust",
});

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-24 border-t border-line py-12 first:border-t-0 first:pt-0">
      <h2 className="subhead">{title}</h2>
      <div className="mt-4 space-y-4 text-base leading-7 text-paper-dim">{children}</div>
    </section>
  );
}

const TOC = [
  { id: "protocol", label: "Protocol" },
  { id: "cryptography", label: "Cryptography" },
  { id: "keys", label: "Key Management" },
  { id: "verification", label: "Verification Methodology" },
  { id: "root-key", label: "Root Authority Key — Status" },
  { id: "open-source", label: "Open Source & Conformance" },
  { id: "privacy", label: "Privacy" },
];

export default function TrustPage() {
  return (
    <main className="mx-auto grid max-w-6xl gap-12 px-5 py-16 sm:px-6 lg:grid-cols-[minmax(0,1fr)_14rem] lg:px-8">
      <div className="max-w-3xl">
      <Breadcrumbs items={[{ label: "Trust Center" }]} className="mb-6" />
      <h1 className="display">Trust Center</h1>
      <p className="mt-6 text-lg leading-8 text-paper-dim">
        Everything on this page is either a fact about the shipped protocol, a fact about what is not yet complete, or
        a link to the primary source. Nothing here is marketing language standing in for a technical claim.
      </p>

      <nav aria-label="Sections" className="mt-6 flex flex-wrap gap-2 text-xs lg:hidden">
        {[
          ["#protocol", "Protocol"],
          ["#cryptography", "Cryptography"],
          ["#keys", "Key Management"],
          ["#verification", "Verification Methodology"],
          ["#root-key", "Root Authority Key — Status"],
          ["#open-source", "Open Source & Conformance"],
          ["#privacy", "Privacy"],
        ].map(([href, label]) => (
          <a key={href} href={href} className="pill">{label}</a>
        ))}
      </nav>

      <div className="mt-12" />
      <Section id="protocol" title="Protocol">
        <p>
          AgenID v1.1.1 is the current locked specification, published and MIT-licensed at{" "}
          <a href="https://github.com/AgenID-protocol/spec" className="text-paper underline hover:no-underline">AgenID-protocol/spec</a>.
          Two errata are on record — a key-identifier URI fix and a number-domain canonicalization rule (E1), and the
          namespace unification onto a single <span className="font-mono">agenid.com</span> domain (E2). Any future
          change to identity, cryptography, serialization, or verification semantics requires a published erratum
          before any implementation follows it; the spec is the source of truth, not the code.
        </p>
      </Section>

      <Section id="cryptography" title="Cryptography">
        <p>
          Manifests and assertions are canonicalized with RFC 8785 JSON Canonicalization Scheme (JCS) before signing —
          the signing input is the JCS bytes of the signed object minus its <span className="font-mono">signature</span> field,
          and the <span className="font-mono">$schema</span> field is part of what&rsquo;s signed.
        </p>
        <p>
          Signatures are pure Ed25519 (RFC 8032) over those canonical bytes directly — no Ed25519ph, no external
          pre-hash step. The only SHA-256 in the protocol produces the <span className="font-mono">manifest_digest</span>{" "}
          data value, which the signature binds; SHA-256 is never itself the signed input.
        </p>
        <p>
          The §8.7 number-domain rule rejects non-finite values and rejects integer-literal canonical tokens with
          magnitude greater than 2⁵³−1 — documented as a rejection case, never as a silently-accepted edge case.
        </p>
      </Section>

      <Section id="keys" title="Key Management">
        <p>
          Every key has its own ULID. A key&rsquo;s <span className="font-mono">role</span> is exactly{" "}
          <span className="font-mono">operator</span> or <span className="font-mono">authority</span> — an operator
          key can never produce a valid VerificationAssertion, and an authority key can never produce a valid
          ManifestProof. That separation is enforced at verification time, not by convention.
        </p>
        {/* This read as a description of a working lifecycle. The KeyDocument schema
            defines active/retired/revoked and the resolver serves whatever is stored, but
            nothing on this deployment writes a retirement or a revocation — every key
            published here is active. Saying what the schema supports and what the
            deployment does are two statements, so they are two sentences. */}
        <p>
          Nothing is ever deleted: a key stays resolvable forever, so a signature made years ago can still be
          checked against the key that made it. The <span className="font-mono">KeyDocument</span> schema defines{" "}
          <span className="font-mono">active</span>, <span className="font-mono">retired</span> and{" "}
          <span className="font-mono">revoked</span> states and the resolver serves whichever is stored — but this
          deployment has no key-rotation or key-revocation flow yet, so every key published here is{" "}
          <span className="font-mono">active</span>. The same is true one level up: agent status transitions
          (<span className="font-mono">CHANGED</span>, <span className="font-mono">STALE</span>,{" "}
          <span className="font-mono">SUSPENDED</span>, <span className="font-mono">REVOKED</span>) are defined in the
          protocol and stored in the registry&rsquo;s schema. Exactly one is written: an operator can permanently revoke
          their own agent at <Link href="/revoke" className="text-paper underline hover:no-underline">/revoke</Link>, and only with its operator key. The
          resolution envelope then carries the signed revocation so anyone can check who made the change. The others are
          never set, and there is no key-revocation flow.
        </p>
        <div className="pt-2"><TwoPathDiagram /></div>
      </Section>

      <Section id="verification" title="Verification Methodology">
        <p>
          Verification is a distinct, signed act — a VerificationAssertion, made by an authority key, bound to one
          specific manifest digest and evidence type. It is never inferred from an operator&rsquo;s own declaration.
        </p>
        {/*
          These five lines said "Issuable." three times and meant it in the SPECIFICATION
          sense — the level is defined, a conforming implementation could issue it. On a
          Trust Center, next to a deployed product, a reader has every reason to read
          "Issuable" as "available to me". It is not: issuing any of L2, L3 or L4 requires
          a VerificationAssertion signed by the root authority key, and that key does not
          exist yet. Defined and issued are now two separate statements per level.
        */}
        <p>
          Two different questions, kept apart deliberately: <em>defined in v1.1.1</em> is a fact about the
          specification, and <em>issued by AgenID today</em> is a fact about this deployment. They are not the same
          answer for any level above L1.
        </p>
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <span className="font-mono">L1_REGISTERED</span> — schema_validation.{" "}
            <strong className="font-semibold text-paper-dim">Defined in v1.1.1 · Issued by AgenID today.</strong>
          </li>
          <li>
            <span className="font-mono">L2_DOMAIN_VERIFIED</span> — dns_txt_challenge / http_wellknown_challenge.{" "}
            <strong className="font-semibold text-paper-dim">Defined in v1.1.1 · Not issued by AgenID today.</strong>{" "}
            The evidence can be collected now at <Link href="/verify/domain" className="text-paper underline hover:no-underline">/verify/domain</Link>; what cannot happen yet is signing the assertion.
          </li>
          <li>
            <span className="font-mono">L3_ORGANIZATION_VERIFIED</span> — business_registry_match / document_review.{" "}
            <strong className="font-semibold text-paper-dim">Defined in v1.1.1 · Not issued by AgenID today.</strong>{" "}
            Deferred behind a written evidence standard as well as the root key.
          </li>
          <li>
            <span className="font-mono">L4_DEPLOYMENT_VERIFIED</span> — deployment_conformance via
            deployment_sample_review.{" "}
            <strong className="font-semibold text-paper-dim">Defined in v1.1.1 · Not issued by AgenID today.</strong>{" "}
            The sampling methodology is also still open — see below.
          </li>
          <li>
            <span className="font-mono">L5_CONTINUOUSLY_MONITORED</span> — a reserved name only. No
            continuous-integrity claim exists in v1.1.1.{" "}
            <strong className="font-semibold text-paper-dim">Not defined · Not issued.</strong>
          </li>
        </ul>
        <p className="rounded-lg border border-amber/40 bg-amber/10 p-4 text-paper-dim">
          <span className="font-semibold">The ceiling on this deployment is L1_REGISTERED.</span> Every level above it
          is a VerificationAssertion signed by the root authority key, and that key has not been generated — see below.
          An operator can complete every step that exists today and will still hold an L1 identity. Nothing on this
          site is an offer of L2, L3 or L4.
        </p>
        <p>
          A VERIFIED claim is scoped to exactly what its evidence type checked. It is never a general safety,
          behavioral, or legal guarantee — verification is not compliance.
        </p>
      </Section>

      <Section id="root-key" title="Root Authority Key — Current Status">
        <p className="rounded-lg border border-amber/40 bg-amber/10 p-4 text-paper-dim">
          <span className="font-semibold">Not yet complete.</span> The production root authority key has not
          completed its HSM ceremony. The verification <em>mechanism</em> for trust anchors — two-path key discovery,
          key roles, revocation — is fully specified and testable today (spec §9.5). What has not happened yet is the
          operational step of generating and ceremonially sealing the actual production root key. This is disclosed
          here rather than implied to be finished, and this page will be updated the day it is.
        </p>
        <p>
          The L4 <span className="font-mono">deployment_sample_review</span> methodology and the CI sync step between
          the spec repository and this site&rsquo;s mirrored schemas/docs are also open items, tracked internally and
          not yet resolved.
        </p>
      </Section>

      <Section id="open-source" title="Open Source &amp; Conformance">
        <p>
          The protocol specification is public and MIT-licensed:{" "}
          <a href="https://github.com/AgenID-protocol/spec" className="text-paper underline hover:no-underline">AgenID-protocol/spec</a>.
          The independent conformance suite is also public and MIT-licensed:{" "}
          <a href="https://github.com/AgenID-protocol/conformance" className="text-paper underline hover:no-underline">AgenID-protocol/conformance</a>{" "}
          — it never imports <span className="font-mono">@agenid/core</span> or calls AgenID&rsquo;s own registry, and
          currently passes 34 of 34 checks in CI on every push.
        </p>
      </Section>

      <Section id="privacy" title="Privacy">
        <p>
          A registered manifest&rsquo;s declared fields (identity, operator, purpose, disclosure) are public by design
          — that is what makes independent verification possible.
          {/* "does not publish a directory … yet" reads as a shipping roadmap, which is a
              claim about a thing nobody has built. State the deployed behaviour instead. */}{" "}
          Registration lists an agent nowhere: by default an agent is found only by its identifier. The{" "}
          <a href="/agents" className="underline">agent directory</a> lists only agents whose operators opted in by
          signing a listing consent with the agent&rsquo;s own operator key, and an operator can withdraw it the same
          way. A listing is not an endorsement and changes no verification level. There is no search or enumeration of
          unlisted agents on this deployment. This changed on 2026-09-23 and is disclosed here rather than silently.
        </p>
        <p>
          This website uses Google Analytics to count page views. Google receives the pages you view, the referring
          page, your device and browser type and an approximate location derived from your IP address, and sets
          cookies such as <span className="font-mono">_ga</span> to tell visits apart. In the European Economic Area,
          the UK and Switzerland it runs without cookies.
        </p>
      </Section>
    </div>
      <aside className="hidden lg:block">
        <Toc items={TOC} />
      </aside>
    </main>
  );
}

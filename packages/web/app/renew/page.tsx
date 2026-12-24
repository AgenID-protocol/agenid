import type { Metadata } from "next";
import Link from "next/link";
import { Breadcrumbs } from "@/components/ui/Breadcrumbs";
import { RenewProofForm } from "@/components/RenewProofForm";
import { RENEWAL_DISCLOSURES } from "@/lib/renew";
import { pageMetadata } from "@/lib/seo";

export const metadata: Metadata = pageMetadata({
  title: "Renew an AI Agent's Proof",
  description:
    "Renew the signed proof behind an AgenID agent identity before or after it expires. You sign with your operator key in your browser; the key is never uploaded.",
  path: "/renew",
});

export default function RenewPage() {
  return (
    <main className="mx-auto max-w-6xl px-5 py-16 sm:px-6 lg:px-8">
      <Breadcrumbs items={[{ label: "Renew a proof" }]} className="mb-6" />
      <h1 className="text-3xl font-bold leading-[1.1] tracking-tight">Renew an agent&rsquo;s proof</h1>
      <p className="mt-4 max-w-2xl text-base leading-relaxed text-muted text-pretty">
        The proof you signed when you registered has an expiry date, and it stops verifying after that. Sign a new one
        here with the key file you downloaded at registration. The private key is used in this tab and never uploaded.
        You can renew before or after the current proof expires.
      </p>
      <ul className="mt-6 max-w-2xl space-y-1.5 text-sm text-muted">
        {RENEWAL_DISCLOSURES.map((d) => (
          <li key={d} className="flex gap-3">
            <span aria-hidden className="mt-2 h-1 w-1 shrink-0 rounded-full bg-muted" />
            <span>{d}</span>
          </li>
        ))}
      </ul>

      <section className="mt-10 grid gap-6 lg:grid-cols-2">
        <RenewProofForm />
        <div className="card p-6">
          <h2 className="text-xl font-semibold tracking-tight">What changes</h2>
          <ul className="mt-3 space-y-2 text-sm text-muted">
            <li>The registry serves your new proof, and the card and badges check against it.</li>
            <li>The public record gains an entry with the digests of the old and new proofs.</li>
            <li>The identifier, the manifest, the operator key and the verification level stay the same.</li>
          </ul>
          <h2 className="mt-6 text-xl font-semibold tracking-tight">Lost the key file?</h2>
          <p className="mt-3 text-sm text-muted">
            Then no one can renew this proof, including AgenID. Register a new identity at{" "}
            <Link href="/issue" className="text-paper underline hover:no-underline">/issue</Link> and stop presenting the
            old one.
          </p>
          <h2 className="mt-6 text-xl font-semibold tracking-tight">Key compromised?</h2>
          <p className="mt-3 text-sm text-muted">
            Do not renew. <Link href="/revoke" className="text-paper underline hover:no-underline">Revoke the identity</Link>{" "}
            and register a new one.
          </p>
          <h2 className="mt-6 text-xl font-semibold tracking-tight">From your own tooling</h2>
          <p className="mt-3 text-sm text-muted">
            <code className="font-mono text-xs">POST /api/v1/agents/&#123;agenid&#125;/proof</code> with a new signed{" "}
            <Link href="/schemas/v1.1.1/manifest-proof.json" className="text-paper underline hover:no-underline">ManifestProof</Link>{" "}
            over the registered manifest. See the{" "}
            <Link href="/docs" className="text-paper underline hover:no-underline">API reference</Link>.
          </p>
        </div>
      </section>
    </main>
  );
}

import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";
import Link from "next/link";
import { getAllPartnerDocs } from "@/lib/partners";
import { SITE_URL } from "@/lib/api";
import { Breadcrumbs } from "@/components/ui/Breadcrumbs";

export const metadata: Metadata = pageMetadata({
  title: "AI Agent Platform Integration Briefs",
  description:
    "How to carry a verifiable agenid:<ULID> through Retell, Vapi, ElevenLabs, Bland, LangChain, MCP servers, Grok Bot and OpenClaw. None is a package.",
  path: "/docs/partners",
});

export default function PartnersIndexPage() {
  const docs = getAllPartnerDocs();

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: "AgenID Partner Integration Briefs",
    url: `${SITE_URL}/docs/partners`,
    description: metadata.description,
    hasPart: docs.map((d) => ({
      "@type": "TechArticle",
      headline: d.title,
      description: d.description,
      url: `${SITE_URL}/docs/partners/${d.slug}`,
    })),
  };

  return (
    <main className="mx-auto max-w-6xl px-5 py-16 sm:px-6 lg:px-8">
      <div className="max-w-4xl">
      {/* eslint-disable-next-line react/no-danger */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />

      <Breadcrumbs items={[{ label: "Docs", href: "/docs" }, { label: "Partner integration briefs" }]} className="mb-6" />
      <h1 className="display !text-4xl md:!text-5xl">Partner Integration Briefs</h1>
      <p className="mt-4 max-w-2xl text-muted">
        Integration <em>patterns</em>, not shipped adapter packages — how to carry an{" "}
        <span className="font-mono">agenid:&lt;ULID&gt;</span> identity through each platform&rsquo;s existing,
        documented API surface and verify it with <span className="font-mono">@agenid/core</span>. The Retell brief also
        covers an integration AgenID hosts, currently in development. Every brief is
        explicit about what&rsquo;s actually shipped versus illustrative.{" "}
        {/* The monorepo has been public since 2026-09-23, so the source is a real destination.
            The package is still not on npm; the sentence says so rather than implying an
            install works. */}
        <span className="text-muted">
          <span className="font-mono">@agenid/core</span> is not published to npm yet, so the briefs describe the
          pattern rather than a package you can install today. Its source is{" "}
          <a className="text-paper underline underline-offset-2 hover:no-underline" href="https://github.com/AgenID-protocol/agenid/tree/main/packages/core" rel="noopener noreferrer" target="_blank">
            public on GitHub
          </a>
          .
        </span>
      </p>

      <div className="mt-10 grid gap-4 sm:grid-cols-2">
        {docs.map((d) => (
          <Link key={d.slug} href={`/docs/partners/${d.slug}`} className="card block p-5 transition hover:border-muted">
            <span className="pill !py-1 !text-xs">{d.category}</span>
            <h2 className="mt-3 text-base font-semibold">{d.title.replace(/^Attaching AgenID Identity to /, "")}</h2>
            <p className="mt-2 text-sm text-muted">{d.description}</p>
          </Link>
        ))}
      </div>
    </div>
    </main>
  );
}

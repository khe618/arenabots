import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { LadderTable } from "@/components/ladder-table";
import { firstSection, Markdown } from "@/components/md";
import { budgetNotice, usageSummary } from "@/lib/budget";
import { getDb } from "@/lib/db";
import { envs } from "@/lib/envs";
import { ladder } from "@/lib/queries";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ env: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { env } = await params;
  const info = envs().find((e) => e.name === env);
  return { title: info?.title ?? "Not found" };
}

export default async function EnvPage({ params }: Props) {
  const { env } = await params;
  const info = envs().find((e) => e.name === env);
  if (!info) notFound();
  const db = await getDb();
  const now = new Date();
  const [rows, usage, notice] = await Promise.all([ladder(db, info.name), usageSummary(db, now), budgetNotice(db, now)]);
  const pct = Math.round(Math.max(usage.cpuFraction, usage.creationsFraction) * 100);
  const rules = firstSection(info.guide_md);
  return (
    <>
      <h1>{info.title}</h1>
      <p className="status">{usage.matchesToday} matches today · budget {pct}% used this month</p>
      {notice && <p className="notice">{notice}</p>}
      <h2>Ladder</h2>
      <LadderTable rows={rows} />
      {rules && (
        <section className="rules">
          <Markdown source={rules} />
        </section>
      )}
    </>
  );
}

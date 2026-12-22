import Link from "next/link";
import { notFound } from "next/navigation";
import { ViewerFrame } from "@/components/viewer-frame";
import { getDb } from "@/lib/db";
import { getEnv } from "@/lib/envs";
import { matchPage } from "@/lib/queries";

export const dynamic = "force-dynamic";

export default async function MatchRoute({ params }: { params: Promise<{ id: string }> }) {
  const m = await matchPage(await getDb(), (await params).id);
  if (!m) notFound();
  const { a, b, seriesScore: s } = m;
  const result = m.winner === null ? "Draw" : `${m.winner === 0 ? a.name : b.name} won`;
  return (
    <>
      <h1 className="vs">
        <span className="side s0"><Link href={`/bot/${a.botId}`}>{a.name}</Link> <small>v{a.versionNumber}</small></span>
        <span className="muted"> vs </span>
        <span className="side s1"><Link href={`/bot/${b.botId}`}>{b.name}</Link> <small>v{b.versionNumber}</small></span>
      </h1>
      <p className="muted">
        <Link href={`/env/${m.env}`}>{getEnv(m.env).title}</Link> · {m.kind} series · {m.playedAt.toISOString().slice(0, 16).replace("T", " ")} UTC
      </p>
      <p className="result"><strong>{result}</strong>{m.reason && <span className="muted"> ({m.reason})</span>}</p>
      <p>Series score: <strong>{s.a}-{s.b}</strong>{s.draws > 0 && <> ({s.draws} drawn)</>} after {s.played} {s.played === 1 ? "match" : "matches"}</p>
      {m.replayAvailable ? <ViewerFrame src={m.viewerUrl} title="Match replay" /> : <p className="notice">This replay has expired.</p>}
    </>
  );
}

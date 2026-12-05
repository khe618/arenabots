import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/lib/db";
import { getEnv } from "@/lib/envs";
import { botPage } from "@/lib/queries";

export const dynamic = "force-dynamic";

const fmt = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");

function Spark({ points }: { points: number[] }) {
  if (points.length < 2) return null;
  const min = Math.min(...points), max = Math.max(...points), span = max - min || 1;
  const d = points.map((p, i) => `${i ? "L" : "M"}${((i / (points.length - 1)) * 300).toFixed(1)},${(58 - ((p - min) / span) * 52).toFixed(1)}`).join(" ");
  return (
    <svg viewBox="0 0 300 64" className="spark" role="img" aria-label="Rating history">
      <path d={d} fill="none" stroke="var(--accent)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export default async function BotPage({ params }: { params: Promise<{ id: string }> }) {
  const page = await botPage(await getDb(), (await params).id);
  if (!page) notFound();
  const { bot, versions, history, recentMatches } = page;
  return (
    <>
      <h1>{bot.name}{bot.isHouse && <span className="tag">house</span>}</h1>
      <p className="muted">
        <Link href={`/env/${bot.env}`}>{getEnv(bot.env).title}</Link>
        {!bot.isHouse && <> · by <Link href={`/u/${encodeURIComponent(bot.owner)}`}>{bot.owner}</Link></>}
      </p>
      <h2>Rating history</h2>
      {history.length ? <Spark points={history.map((h) => h.rating)} /> : <p className="muted">No rated matches yet.</p>}
      <h2>Versions</h2>
      <div className="scroll">
        <table>
          <thead><tr><th>Version</th><th>State</th><th className="num">Rating</th><th className="num">W-D-L</th><th>Uploaded</th></tr></thead>
          <tbody>
            {versions.map((v) => (
              <tr key={v.id}>
                <td>v{v.number}</td>
                <td>{v.state}{v.failReason && <span className="muted"> ({v.failReason})</span>}</td>
                <td className="num">{v.state === "active" || v.games > 0 ? v.rating.toFixed(1) : "-"}</td>
                <td className="num">{v.wins}-{v.draws}-{v.losses}</td>
                <td>{fmt(v.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h2>Recent matches</h2>
      {recentMatches.length ? (
        <div className="scroll">
          <table>
            <thead><tr><th>When</th><th>Result</th><th>Opponent</th><th /></tr></thead>
            <tbody>
              {recentMatches.map((m) => (
                <tr key={m.id}>
                  <td>{fmt(m.playedAt)}</td>
                  <td className={m.result === "win" ? "up" : m.result === "loss" ? "down" : ""}>{m.result}</td>
                  <td><Link href={`/bot/${m.opponentBotId}`}>{m.opponentName}</Link></td>
                  <td><Link href={`/match/${m.id}`}>{m.replayAvailable ? "watch" : "details"}</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="muted">No matches yet.</p>}
    </>
  );
}

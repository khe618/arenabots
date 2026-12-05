import Link from "next/link";
import type { LadderRow } from "@/lib/queries";

export function LadderTable({ rows }: { rows: LadderRow[] }) {
  if (!rows.length) return <p className="muted">No bots on the ladder yet.</p>;
  return (
    <div className="scroll">
      <table className="ladder">
        <thead>
          <tr><th>#</th><th>Bot</th><th>Owner</th><th className="num">Rating</th><th className="num">W-D-L</th><th className="num">Trend</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.versionId}>
              <td className="num">{r.rank}</td>
              <td><Link href={`/bot/${r.botId}`}>{r.botName}</Link>{r.isHouse && <span className="tag">house</span>}</td>
              <td>{r.isHouse ? <span className="muted">-</span> : <Link href={`/u/${encodeURIComponent(r.owner)}`}>{r.owner}</Link>}</td>
              <td className="num" title={`mu ${r.mu.toFixed(1)}, sigma ${r.sigma.toFixed(1)}`}>{r.rating.toFixed(1)}</td>
              <td className="num">{r.wdl}</td>
              <td className={`num ${r.trend > 0.05 ? "up" : r.trend < -0.05 ? "down" : ""}`}>{r.trend > 0.05 ? "+" : ""}{r.trend.toFixed(1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

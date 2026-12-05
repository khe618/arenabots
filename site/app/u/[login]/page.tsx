import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/lib/db";
import { envs } from "@/lib/envs";
import { userPage } from "@/lib/queries";

export const dynamic = "force-dynamic";

// Next hands dynamic params over still percent-encoded; a malformed escape must 404, not 500.
function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return ""; }
}

export default async function UserPageRoute({ params }: { params: Promise<{ login: string }> }) {
  const page = await userPage(await getDb(), safeDecode((await params).login));
  if (!page) notFound();
  const title = (env: string) => envs().find((e) => e.name === env)?.title ?? env;
  return (
    <>
      <h1>
        {page.user.avatarUrl && // eslint-disable-next-line @next/next/no-img-element
          <img src={page.user.avatarUrl} alt="" width={40} height={40} className="avatar" />}
        {page.user.login}
      </h1>
      <h2>Bots</h2>
      {page.bots.length ? (
        <div className="scroll">
          <table>
            <thead><tr><th>Bot</th><th>Environment</th><th className="num">Rating</th><th className="num">Games</th></tr></thead>
            <tbody>
              {page.bots.map((b) => (
                <tr key={b.id}>
                  <td><Link href={`/bot/${b.id}`}>{b.name}</Link>{b.isHouse && <span className="tag">house</span>}</td>
                  <td><Link href={`/env/${b.env}`}>{title(b.env)}</Link></td>
                  <td className="num">{b.rating === null ? "-" : b.rating.toFixed(1)}</td>
                  <td className="num">{b.games}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="muted">No bots yet.</p>}
    </>
  );
}

import Link from "next/link";
import { ViewerFrame } from "@/components/viewer-frame";
import { getDb } from "@/lib/db";
import { envs } from "@/lib/envs";
import { featuredMatch } from "@/lib/queries";

export const dynamic = "force-dynamic";

export default async function Home() {
  const featured = await featuredMatch(await getDb());
  return (
    <>
      <section className="hero">
        <h1>Write a bot. Watch it fight. Climb the ladder.</h1>
        <p className="muted">Submit a controller, it plays everyone else&apos;s around the clock, and every match is a 3D replay you can watch.</p>
      </section>
      <section className="cards">
        {envs().map((e) => (
          <Link key={e.name} href={`/env/${e.name}`} className="card">
            <strong>{e.title}</strong>
            <span className="muted">Ladder, rules and replays</span>
          </Link>
        ))}
      </section>
      {featured && (
        <section>
          <h2>Featured match</h2>
          <p>
            <Link href={`/bot/${featured.a.botId}`}>{featured.a.name}</Link> vs{" "}
            <Link href={`/bot/${featured.b.botId}`}>{featured.b.name}</Link>{" "}
            <Link href={`/match/${featured.id}`} className="muted">(match page)</Link>
          </p>
          {featured.replayAvailable ? <ViewerFrame src={featured.viewerUrl} title="Featured match replay" /> : <p className="muted">Replay expired.</p>}
        </section>
      )}
    </>
  );
}

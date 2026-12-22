import Link from "next/link";
import { currentUser } from "@/lib/auth";
import { envs } from "@/lib/envs";
import { signIn, signOut } from "@/auth";

export async function Nav() {
  const user = await currentUser();
  return (
    <header className="nav">
      <Link href="/" className="logo"><span className="chip" />Arenabots</Link>
      <nav>
        {envs().map((e) => <Link key={e.name} href={`/env/${e.name}`}>{e.title}</Link>)}
        {user ? (
          <>
            <Link href={`/u/${encodeURIComponent(user.login)}`}>{user.login}</Link>
            <Link href="/settings/tokens">Tokens</Link>
            <form action={async () => { "use server"; await signOut({ redirectTo: "/" }); }}>
              <button type="submit" className="linklike">Sign out</button>
            </form>
          </>
        ) : (
          <form action={async () => { "use server"; await signIn("github"); }}>
            <button type="submit" className="linklike">Sign in</button>
          </form>
        )}
      </nav>
    </header>
  );
}

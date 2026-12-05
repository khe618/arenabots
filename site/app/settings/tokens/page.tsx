import { currentUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { listTokens } from "@/lib/tokens";
import { signIn } from "@/auth";
import { CreateForm } from "./create-form";
import { revokeTokenAction } from "./actions";

export const dynamic = "force-dynamic";

export default async function TokensPage() {
  const user = await currentUser();
  if (!user) {
    return (
      <main>
        <h1>API tokens</h1>
        <form action={async () => { "use server"; await signIn("github", { redirectTo: "/settings/tokens" }); }}>
          <button type="submit">Sign in with GitHub</button>
        </form>
      </main>
    );
  }
  const tokens = await listTokens(await getDb(), user.id);
  const fmt = (d: Date | null) => (d ? d.toISOString().slice(0, 16).replace("T", " ") : "never");
  return (
    <main>
      <h1>API tokens</h1>
      <p>Signed in as {user.login}.</p>
      <CreateForm />
      <table>
        <thead>
          <tr><th>Label</th><th>Created</th><th>Last used</th><th /></tr>
        </thead>
        <tbody>
          {tokens.map((t) => (
            <tr key={t.id}>
              <td>{t.label || "(no label)"}</td>
              <td>{fmt(t.createdAt)}</td>
              <td>{fmt(t.lastUsedAt)}</td>
              <td>
                {t.revokedAt ? "revoked" : (
                  <form action={revokeTokenAction}>
                    <input type="hidden" name="id" value={t.id} />
                    <button type="submit">Revoke</button>
                  </form>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}

import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";
import { getDb } from "@/lib/db";
import { upsertGithubUser } from "@/lib/users";

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [GitHub],
  session: { strategy: "jwt" },
  callbacks: {
    // Open sign-in: any GitHub account may join.
    async signIn({ account, profile }) {
      return account?.provider === "github" && !!profile?.id;
    },
    async jwt({ token, account, profile }) {
      if (account?.provider === "github" && profile?.id) {
        const user = await upsertGithubUser(await getDb(), {
          githubId: Number(profile.id),
          login: String(profile.login ?? profile.name ?? profile.id),
          avatarUrl: (profile.avatar_url as string | undefined) ?? null,
        });
        token.userId = user.id;
      }
      return token;
    },
    async session({ session, token }) {
      if (token.userId) (session.user as { id?: string }).id = token.userId as string;
      return session;
    },
  },
});

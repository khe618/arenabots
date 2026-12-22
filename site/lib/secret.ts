import { timingSafeEqual } from "node:crypto";

/** Constant-time comparison; false when either side is missing or empty. */
export function secretOk(got: string | null | undefined, want: string | undefined): boolean {
  if (!want || !got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** `Authorization: Bearer <want>` (what Vercel Cron sends with CRON_SECRET). */
export function bearerOk(header: string | null, want: string | undefined): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  return secretOk(header.slice("Bearer ".length), want);
}

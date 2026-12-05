"use server";

import { revalidatePath } from "next/cache";
import { currentUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { createToken, revokeToken } from "@/lib/tokens";

export type CreateState = { token?: string; error?: string };

export async function createTokenAction(_prev: CreateState, form: FormData): Promise<CreateState> {
  const user = await currentUser();
  if (!user) return { error: "Not signed in" };
  const label = String(form.get("label") ?? "").trim().slice(0, 80);
  const { token } = await createToken(await getDb(), user.id, label);
  revalidatePath("/settings/tokens");
  return { token };
}

export async function revokeTokenAction(form: FormData): Promise<void> {
  const user = await currentUser();
  if (!user) return;
  await revokeToken(await getDb(), user.id, String(form.get("id")));
  revalidatePath("/settings/tokens");
}

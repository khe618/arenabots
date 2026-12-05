"use server";

import { revalidatePath } from "next/cache";
import { currentUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { createToken, revokeToken, TokenLimitError } from "@/lib/tokens";

export type CreateState = { token?: string; error?: string };

export async function createTokenAction(_prev: CreateState, form: FormData): Promise<CreateState> {
  const user = await currentUser();
  if (!user) return { error: "Not signed in" };
  const label = String(form.get("label") ?? "").trim().slice(0, 80);
  try {
    const { token } = await createToken(await getDb(), user.id, label);
    revalidatePath("/settings/tokens");
    return { token };
  } catch (e) {
    if (e instanceof TokenLimitError) return { error: e.message };
    throw e;
  }
}

export async function revokeTokenAction(form: FormData): Promise<void> {
  const user = await currentUser();
  if (!user) return;
  await revokeToken(await getDb(), user.id, String(form.get("id")));
  revalidatePath("/settings/tokens");
}

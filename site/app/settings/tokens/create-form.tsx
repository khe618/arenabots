"use client";

import { useActionState } from "react";
import { createTokenAction, type CreateState } from "./actions";

export function CreateForm() {
  const [state, action, pending] = useActionState<CreateState, FormData>(createTokenAction, {});
  return (
    <div>
      <form action={action}>
        <input name="label" placeholder="Label (e.g. laptop)" maxLength={80} />{" "}
        <button type="submit" disabled={pending}>Create token</button>
      </form>
      {state.error && <p role="alert">{state.error}</p>}
      {state.token && (
        <div>
          <p>Copy this now; it will not be shown again.</p>
          <pre>{state.token}</pre>
          <pre>{`arenabots login --token ${state.token}`}</pre>
        </div>
      )}
    </div>
  );
}

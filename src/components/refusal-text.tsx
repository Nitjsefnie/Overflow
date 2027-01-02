import type { ReactNode } from "react";

// The routes' text is for API clients.
export function refusalText(error: { code?: string; message?: string } | null | undefined, fallback: ReactNode): ReactNode {
  if (error?.code !== "UNAUTHENTICATED") return error?.message ?? fallback;
  return (
    <>
      Your sign-in has ended. What you entered stays on this page:{" "}
      <a href="/" target="_blank">sign in again in a new tab</a>, then come back and try again.
    </>
  );
}

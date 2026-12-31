"use client";

import { useEffect } from "react";

const KEY = "work-mail-confirm";

function hashToken(): string | null {
  return new URLSearchParams(window.location.hash.slice(1)).get(KEY);
}

function clearHash() {
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

/** The mailed link's token, taken off the URL so it stays out of history, bookmarks and the address bar, or kept from before the sign-in. */
export function takeConfirmToken(): string | null {
  const token = hashToken();
  if (token !== null) clearHash();
  try {
    const kept = window.sessionStorage.getItem(KEY);
    window.sessionStorage.removeItem(KEY);
    return token ?? kept;
  } catch {
    return token;
  }
}

/** Keeps the token of a confirmation link opened signed out in this tab, since the sign-in returns to a bare dashboard. */
export function KeepWorkMailConfirmation() {
  useEffect(() => {
    const token = hashToken();
    if (token === null) return;
    try {
      window.sessionStorage.setItem(KEY, token);
      clearHash();
    } catch {
      // A browser that refuses storage leaves the link as it was: it works again once signed in.
    }
  }, []);
  return null;
}

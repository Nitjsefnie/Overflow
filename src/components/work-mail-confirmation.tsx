"use client";

import { useEffect } from "react";

const KEY = "work-mail-confirm";

function hashToken(): string | null {
  return new URLSearchParams(window.location.hash.slice(1)).get(KEY);
}

function clearHash() {
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

/** The mailed token, off the URL or kept from before the sign-in. */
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

export function KeepWorkMailConfirmation() {
  useEffect(() => {
    const token = hashToken();
    if (token === null) return;
    try {
      window.sessionStorage.setItem(KEY, token);
      clearHash();
    } catch {
      // Without storage the link still works once signed in.
    }
  }, []);
  return null;
}

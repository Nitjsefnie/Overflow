"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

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
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    const token = hashToken();
    let kept = token;
    try {
      if (token !== null) {
        window.sessionStorage.setItem(KEY, token);
        clearHash();
      }
      kept = window.sessionStorage.getItem(KEY);
    } catch {
      // Without storage the link still works once signed in.
    }
    setWaiting(kept !== null);
  }, []);
  return waiting ? <p className="feedback" role="status"><Link href="/">Sign in</Link> to confirm your address.</p> : null;
}

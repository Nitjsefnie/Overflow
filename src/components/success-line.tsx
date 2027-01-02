"use client";

import { useEffect, useRef, type ReactNode } from "react";

/** Takes the focus of a removed control. */
export function SuccessLine({ message }: { message: ReactNode }) {
  const lineRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { lineRef.current?.focus(); }, [message]);
  return <p ref={lineRef} className="feedback success" role="status" tabIndex={-1}>{message}</p>;
}

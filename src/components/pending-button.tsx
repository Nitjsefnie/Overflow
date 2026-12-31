import type { ComponentProps } from "react";

export function PendingButton({ pending, onClick, ...button }: ComponentProps<"button"> & { pending: boolean }) {
  return (
    <button {...button} aria-disabled={pending || undefined}
      onClick={(event) => { if (pending) event.preventDefault(); else onClick?.(event); }} />
  );
}

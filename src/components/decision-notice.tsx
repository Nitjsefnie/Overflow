"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { SuccessLine } from "@/components/success-line";

type Feedback = { kind: "error" | "success"; message: ReactNode } | null;

const Announce = createContext<((message: ReactNode) => void) | null>(null);

export function DecisionNotice({ children }: { children: ReactNode }) {
  const [notice, setNotice] = useState<ReactNode>(null);
  return (
    <Announce value={setNotice}>
      {notice === null ? null : <SuccessLine message={notice} />}
      {children}
    </Announce>
  );
}

export function useDecisionFeedback(): [Feedback, (next: Feedback) => void] {
  const announce = useContext(Announce);
  const [feedback, setFeedback] = useState<Feedback>(null);
  return [feedback, (next) => {
    const announced = announce !== null && next?.kind === "success";
    announce?.(announced ? next.message : null);
    setFeedback(announced ? null : next);
  }];
}

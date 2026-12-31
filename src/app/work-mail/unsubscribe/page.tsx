import type { Metadata } from "next";
import { PublicAppShell } from "@/components/app-shell";
import { WorkMailUnsubscribe } from "@/components/work-mail-unsubscribe";

export const metadata: Metadata = { title: "Work-mail unsubscribe" };

export default function WorkMailUnsubscribePage() {
  return (
    <PublicAppShell>
      <WorkMailUnsubscribe />
    </PublicAppShell>
  );
}

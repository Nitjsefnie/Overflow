import type { Metadata } from "next";
import { AppShell } from "@/components/app-shell";
import { ApiTokenPanel } from "@/components/api-token-panel";
import { RepositoryForm } from "@/components/repository-form";
import { confirmSignInForApiToken, signInForRepositoryRegistration } from "@/lib/auth/sign-in-actions";
import { isModeratorSession, requireMemberPageSession } from "@/lib/dashboard/session";
import { PostgresApiTokenStore } from "@/lib/tokens/postgres-store";
import { registrationAppConfigured, registrationAppInstall } from "@/lib/github/registration-app-display";
import { readEnv } from "@/lib/env";
import { listRegisteredCatalogs } from "@/lib/dashboard/registered-repositories";
import type { PageQuery } from "@/lib/page-query";

export const metadata: Metadata = { title: "Register a repository" };

export default async function NewRepositoryPage({ searchParams }: { searchParams?: Promise<PageQuery> } = {}) {
  const query = (await searchParams) ?? {};
  const session = await requireMemberPageSession("/repositories/new", query);
  const catalogs = await listRegisteredCatalogs(session.user.id);
  const tokenSummary = await new PostgresApiTokenStore().getTokenSummary(session.user.id);
  const appConfigured = registrationAppConfigured(process.env);
  return (
    <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
      <RepositoryForm
        registrationAppConfigured={appConfigured}
        registrationAppInstall={appConfigured ? registrationAppInstall(readEnv("GITHUB_REGISTRATION_APP_SLUG")) : null}
        canAdministerGitHubWebhooks={session.user.canAdministerWebhooks}
        reauthorizeAction={signInForRepositoryRegistration}
        appSignInAction={confirmSignInForApiToken}
      />
      {catalogs.length === 0 ? null : (
        <RepositoryForm
          variant="catalog-change"
          catalogs={catalogs.filter((catalog) => catalog.instanceUrl === null)}
          chosenCatalog={typeof query.catalog === "string" ? query.catalog : undefined}
        />
      )}
      <ApiTokenPanel
        reauthenticateAction={confirmSignInForApiToken}
        summary={tokenSummary
          ? {
            createdAt: tokenSummary.createdAt.toISOString(),
            expiresAt: tokenSummary.expiresAt.toISOString(),
            confirmedAt: tokenSummary.confirmedAt?.toISOString() ?? null,
            expired: tokenSummary.expired,
          }
          : null}
      />
    </AppShell>
  );
}

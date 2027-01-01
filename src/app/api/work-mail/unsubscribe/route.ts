import { errorResponse } from "@/lib/http/error-response";
import { PostgresWorkMailStore } from "@/lib/accounts/work-mail-store";

export type WorkMailUnsubscribeRouteDependencies = { unsubscribe: (token: string) => Promise<boolean> };

function page(body: string): Response {
  return new Response(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Stop Overflow work emails</title></head>
<body>
<h1>Stop Overflow work emails</h1>
${body}
</body>
</html>
`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

const DELETED = "<p>The address is deleted. No more work mail is sent to it.</p>";
const OUT_OF_DATE = `<p>This link is out of date: the address it was sent to has been removed or changed since.
If mail still arrives, use the link in the newest one, or remove the address on your <a href="/dashboard">dashboard</a>.</p>`;

// RFC 8058's one-click POST carries no cookie and a form body: the signed token is the only authority.
export function createWorkMailUnsubscribePostHandler(dependencies: WorkMailUnsubscribeRouteDependencies) {
  return async function unsubscribeWorkMail(request: Request): Promise<Response> {
    try {
      const deleted = await dependencies.unsubscribe(new URL(request.url).searchParams.get("token") ?? "");
      // Only the page's own form names HTML; a mail client takes anything.
      if (request.headers.get("accept")?.includes("text/html")) return page(deleted ? DELETED : OUT_OF_DATE);
      return Response.json({ received: true, deleted });
    } catch {
      console.error("Work mail unsubscribe failed.");
      return errorResponse(502, "UPSTREAM_FAILURE", "Unable to unsubscribe.");
    }
  };
}

/** A client without one-click support opens the link with GET, which only offers the POST: a form with no action posts to this URL. */
export async function GET(): Promise<Response> {
  return page('<form method="post"><button type="submit">Unsubscribe</button></form>');
}

export const POST = createWorkMailUnsubscribePostHandler({
  unsubscribe: (token) => new PostgresWorkMailStore().unsubscribe(token),
});

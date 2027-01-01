import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkMailUnsubscribePostHandler, GET } from "@/app/api/work-mail/unsubscribe/route";

const url = "https://overflow.internal/api/work-mail/unsubscribe";

afterEach(() => vi.restoreAllMocks());

// RFC 8058's one-click shape: no cookies, no Origin, a form-encoded body.
function oneClick(query: string, init: RequestInit = {}): Request {
  return new Request(`${url}${query}`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click", ...init,
  });
}

describe("POST /api/work-mail/unsubscribe", () => {
  it.each([true, false])("needs no session, origin or JSON body, and says whether the address was deleted (%s)", async (deleted) => {
    const form = new FormData();
    form.set("List-Unsubscribe", "One-Click");
    for (const [request, token] of [
      [oneClick("?token=a.b%2Bc"), "a.b+c"],
      [oneClick("?token=a.b", { headers: { origin: "https://mail.example" }, body: form }), "a.b"],
      [oneClick(""), ""],
    ] as const) {
      const unsubscribe = vi.fn(async () => deleted);
      const response = await createWorkMailUnsubscribePostHandler({ unsubscribe })(request);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ received: true, deleted });
      expect(unsubscribe).toHaveBeenCalledExactlyOnceWith(token);
    }
  });

  it("answers 502 without the error text when the delete fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unsubscribe = async () => { throw new Error("secret database detail"); };
    const response = await createWorkMailUnsubscribePostHandler({ unsubscribe })(oneClick("?token=a.b"));
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("secret database detail");
    expect(error).toHaveBeenCalledExactlyOnceWith("Work mail unsubscribe failed.");
  });
});

describe("the page a mail client without one-click support opens", () => {
  it("has one form that posts back to the same URL, without redirecting or acting", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await response.text();
    expect(html.match(/<form\b[^>]*>/g)).toEqual(['<form method="post">']);
    expect(html).toMatch(/<button type="submit">/);
    expect(html).not.toMatch(/<script|http-equiv/i);
  });

  it.each([[true, "The address is deleted."], [false, "This link is out of date"]])("answers its form in a sentence (deleted: %s)", async (deleted, text) => {
    const accept = "text/html,application/xhtml+xml,*/*;q=0.8";
    const response = await createWorkMailUnsubscribePostHandler({ unsubscribe: async () => deleted })(oneClick("?token=a.b", { headers: { accept } }));
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await response.text()).toContain(text);
  });
});

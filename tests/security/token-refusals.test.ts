import { expect, it } from "vitest";
import { credentialRequired, tokenNotAccepted } from "@/lib/security/token-refusals";
import { useTrustedOrigin } from "../support/trusted-origin";

useTrustedOrigin();

it("names the page of this instance that generates a token", () => {
  expect(tokenNotAccepted()).toBe("The supplied API token was not accepted. Tokens expire 90 days after their first use and stop working when a new one is generated. Generate a token under \"Overflow API token\" at https://overflow.example/repositories/new.");
  expect(credentialRequired()).toBe("Sign in, or send an API token as \"Authorization: Bearer <token>\". Generate one under \"Overflow API token\" at https://overflow.example/repositories/new.");
});

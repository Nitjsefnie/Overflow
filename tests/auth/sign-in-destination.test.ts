import { expect, it } from "vitest";
import { readSignInDestination, signInFor } from "@/lib/auth/sign-in-destination";

it.each([
  ["/issues?page=2&label=a+b#top", "/issues?page=2&label=a+b#top"],
  ["//elsewhere.example/team", null],
  ["/\\elsewhere.example/team", null],
  ["/\t/elsewhere.example/team", null],
  ["https://elsewhere.example/team", null],
  ["/.//elsewhere.example/team", null], ["/a/..//elsewhere.example/team", null], ["/./\\elsewhere.example/team", null],
  ["team", null], [["/team"], null],
  [undefined, null],
])("reads %j as the destination %j", (next, destination) => {
  expect(readSignInDestination(next)).toBe(destination);
});

it("gives back the page and the query it was asked to keep", () => {
  const next = new URL(signInFor("/issues", { page: "2", label: ["a b", "c&d"], empty: undefined }), "http://site.invalid").searchParams.get("next");
  expect(readSignInDestination(next)).toBe("/issues?page=2&label=a+b&label=c%26d");
});

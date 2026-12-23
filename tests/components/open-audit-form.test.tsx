/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import ModerationPage from "@/app/moderation/page";
import { OpenAuditForm } from "@/components/open-audit-form";
import { MINIMUM_CALIBRATION_SAMPLE_SIZE } from "@/lib/calibration/statistics";
import type { ModerationRepositoryProjection } from "@/lib/dashboard/queries";
import type { AuditCandidateProjection } from "@/lib/dashboard/settlement-calibration";
import { MAX_REASON_LENGTH } from "@/lib/validation/reason";

// Bind the page/route graph to this file's mocks and release it afterward.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

const { redirect, refresh, sql } = vi.hoisted(() => ({ redirect: vi.fn(), refresh: vi.fn(), sql: vi.fn() }));

vi.mock("next/navigation", () => ({ redirect, useRouter: () => ({ refresh }) }));
vi.mock("@/lib/db/client", () => ({ getSql: () => sql }));
vi.mock("@/lib/dashboard/session", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/dashboard/session")>(),
  requireMemberPageSession: async () => ({
    user: { id: "moderator-1", role: "MODERATOR", name: "Moderator" },
  }),
}));

const miraId = "00000000-0000-4000-8000-000000000001";
const nilsId = "00000000-0000-4000-8000-000000000002";
const repositoryId = "00000000-0000-4000-8000-000000000003";
const auditId = "00000000-0000-4000-8000-000000000004";

const candidates: AuditCandidateProjection[] = [
  {
    id: miraId,
    githubLogin: "mira",
    githubUserId: 101,
    enforcementState: "ACTIVE",
    selfWorkPairCount: 12,
    outsiderPairCount: 30,
    openAuditId: null,
  },
  {
    id: nilsId,
    githubLogin: "nils",
    githubUserId: 102,
    enforcementState: "ACTIVE",
    selfWorkPairCount: 4,
    outsiderPairCount: 6,
    openAuditId: auditId,
  },
];

const repositories: ModerationRepositoryProjection[] = [{ id: repositoryId, ownerName: "overflow/ledger" }];

const startedAt = "2026-01-01T00:00";
const endedAt = "2026-02-01T00:00";
// The inputs are read as UTC (their labels say so), so the instant the form sends is the
// typed wall-clock value read at UTC — pinned as a literal, never derived from the zone
// of the machine running the test.
const startedAtInstant = "2026-01-01T00:00:00.000Z";
const endedAtInstant = "2026-02-01T00:00:00.000Z";

function comparison() {
  return {
    selfWork: { count: 12, meanDelta: 2, medianDelta: 2 },
    outsider: { count: 3, meanDelta: -1, medianDelta: -1 },
    differenceBetweenMeans: 3,
  };
}

function accountWidePreview() {
  return {
    targetAccountId: miraId,
    repositoryId: null,
    sampleStartedAt: startedAtInstant,
    sampleEndedAt: endedAtInstant,
    comparison: comparison(),
    meetsMinimumSampleSize: false,
  };
}

function cohortResponse(preview: unknown) {
  return new Response(JSON.stringify({ preview }), { status: 200 });
}

async function previewAccountWideCohort() {
  chooseTarget(miraId);
  chooseWindow();
  fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));
  await waitFor(() => {
    expect(screen.getByRole("region", { name: "Cohort preview" })).toBeInTheDocument();
  });
}

function chooseWindow() {
  fireEvent.change(screen.getByLabelText("Sample window start (UTC)"), { target: { value: startedAt } });
  fireEvent.change(screen.getByLabelText("Sample window end (UTC)"), { target: { value: endedAt } });
}

function chooseTarget(accountId: string) {
  fireEvent.change(screen.getByLabelText("Audit target"), { target: { value: accountId } });
}

function writeReason(reason: string) {
  fireEvent.change(screen.getByLabelText("Reason for opening the audit"), { target: { value: reason } });
}

afterEach(() => {
  redirect.mockClear();
  refresh.mockClear();
  sql.mockReset();
  vi.unstubAllGlobals();
});

describe("open audit form", () => {
  it("distinguishes shared logins by GitHub id while leaving a unique login unchanged", () => {
    const offered = [
      { ...candidates[0]!, githubLogin: "shared" },
      { ...candidates[0]!, id: nilsId, githubLogin: "shared", githubUserId: 102 },
      { ...candidates[0]!, id: repositoryId, githubLogin: "unique", githubUserId: 103 },
    ];
    render(<OpenAuditForm candidates={offered} repositories={repositories} />);

    expect(screen.getByRole("option", { name: "shared (GitHub id 101) · 12 self-work · 30 outsider settlements" }))
      .toHaveValue(miraId);
    expect(screen.getByRole("option", { name: "shared (GitHub id 102) · 12 self-work · 30 outsider settlements" }))
      .toHaveValue(nilsId);
    expect(screen.getByRole("option", { name: "unique · 12 self-work · 30 outsider settlements" }))
      .toHaveValue(repositoryId);
  });

  it.each([[miraId, 101], [nilsId, 102]] as const)(
    "identifies a preview for shared-login account %s by its GitHub id",
    async (targetId, githubUserId) => {
      vi.stubGlobal("fetch", vi.fn(async () => cohortResponse(accountWidePreview())));
      const offered = [
        { ...candidates[0]!, githubLogin: "shared" },
        { ...candidates[0]!, id: nilsId, githubLogin: "shared", githubUserId: 102 },
      ];
      render(<OpenAuditForm candidates={offered} repositories={repositories} />);
      chooseTarget(targetId);
      chooseWindow();
      fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

      await waitFor(() => {
        expect(screen.getByText(`Previewed shared (GitHub id ${githubUserId}) · all repositories · ${startedAt} to ${endedAt}`))
          .toBeVisible();
      });
    },
  );

  it("lists every candidate with its cohort counts and marks the accounts already under audit", () => {
    vi.stubGlobal("fetch", vi.fn());
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    expect(screen.getByRole("option", { name: "mira · 12 self-work · 30 outsider settlements" })).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "nils · 4 self-work · 6 outsider settlements · audit already open" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "All repositories" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "overflow/ledger" })).toBeInTheDocument();
  });

  it("reads a candidate's outsider settlement count with the plural its count takes", () => {
    vi.stubGlobal("fetch", vi.fn());
    const singlePairCandidate: AuditCandidateProjection = {
      id: miraId,
      githubLogin: "single",
      githubUserId: 101,
      enforcementState: "ACTIVE",
      selfWorkPairCount: 3,
      outsiderPairCount: 1,
      openAuditId: null,
    };
    render(<OpenAuditForm candidates={[singlePairCandidate]} repositories={repositories} />);

    expect(screen.queryByRole("option", { name: "single · 3 self-work · 1 outsider settlements" })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "single · 3 self-work · 1 outsider settlement" })).toBeInTheDocument();
  });

  it("refuses to open an audit without a target or without both sample window bounds", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseWindow();
    writeReason("The self-work sample is settling far above the outsider sample.");
    fireEvent.click(screen.getByRole("button", { name: "Open audit" }));

    expect(screen.getByRole("alert")).toHaveTextContent("Choose an audit target and both sample window bounds.");
    expect(fetchMock).not.toHaveBeenCalled();

    chooseTarget(miraId);
    fireEvent.change(screen.getByLabelText("Sample window end (UTC)"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Open audit" }));

    expect(screen.getByRole("alert")).toHaveTextContent("Choose an audit target and both sample window bounds.");
    expect(fetchMock).not.toHaveBeenCalled();

    // An empty bound is not a timestamp, so it has to be refused before any conversion.
    fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

    expect(screen.getByRole("alert")).toHaveTextContent("Choose an audit target and both sample window bounds.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads each cohort preview's pair counts with the plural its count takes", async () => {
    const fetchMock = vi.fn().mockResolvedValue(cohortResponse({
      targetAccountId: miraId,
      repositoryId: null,
      sampleStartedAt: startedAtInstant,
      sampleEndedAt: endedAtInstant,
      comparison: {
        selfWork: { count: 1, meanDelta: 2, medianDelta: 2 },
        outsider: { count: 1, meanDelta: -1, medianDelta: -1 },
        differenceBetweenMeans: 3,
      },
      meetsMinimumSampleSize: false,
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

    await waitFor(() => {
      expect(screen.getByText("Self-work sample · 1 pair · mean delta +2")).toBeInTheDocument();
    });
    expect(screen.queryByText("Self-work sample · 1 pairs · mean delta +2")).not.toBeInTheDocument();
    expect(screen.getByText("Outsider settlement sample · 1 pair · mean delta −1")).toBeInTheDocument();
    expect(screen.queryByText("Outsider settlement sample · 1 pairs · mean delta −1")).not.toBeInTheDocument();
  });

  it("rounds a fractional cohort mean to the digits a reader uses", async () => {
    const fetchMock = vi.fn().mockResolvedValue(cohortResponse({
      targetAccountId: miraId,
      repositoryId: null,
      sampleStartedAt: startedAtInstant,
      sampleEndedAt: endedAtInstant,
      comparison: {
        selfWork: { count: 7, meanDelta: -4 / 7, medianDelta: -4 / 7 },
        outsider: { count: 3, meanDelta: -1, medianDelta: -1 },
        differenceBetweenMeans: 3,
      },
      meetsMinimumSampleSize: false,
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

    await waitFor(() => {
      expect(screen.getByText("Self-work sample · 7 pairs · mean delta −0.57")).toBeInTheDocument();
    });
    expect(
      screen.queryByText("Self-work sample · 7 pairs · mean delta −0.5714285714285714"),
    ).not.toBeInTheDocument();
  });

  it("keeps the shared formatter's en-US grouping for a large positive mean", async () => {
    const fetchMock = vi.fn().mockResolvedValue(cohortResponse({
      targetAccountId: miraId,
      repositoryId: null,
      sampleStartedAt: startedAtInstant,
      sampleEndedAt: endedAtInstant,
      comparison: {
        selfWork: { count: 12, meanDelta: 1300, medianDelta: 1300 },
        outsider: { count: 3, meanDelta: -1, medianDelta: -1 },
        differenceBetweenMeans: 3,
      },
      meetsMinimumSampleSize: false,
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

    await waitFor(() => {
      expect(screen.getByText("Self-work sample · 12 pairs · mean delta +1,300")).toBeInTheDocument();
    });
    expect(screen.queryByText("Self-work sample · 12 pairs · mean delta +1300")).not.toBeInTheDocument();
  });

  it("caps the audit reason at the length the API accepts", () => {
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    expect(screen.getByLabelText("Reason for opening the audit")).toHaveProperty("maxLength", MAX_REASON_LENGTH);
  });

  it("refuses a blank reason before any request is sent", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    writeReason("   ");
    fireEvent.click(screen.getByRole("button", { name: "Open audit" }));

    expect(screen.getByRole("alert")).toHaveTextContent("Enter a nonblank reason before opening an audit.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("previews the account-wide cohort and states the sample floor it misses", async () => {
    const fetchMock = vi.fn(async () => cohortResponse(accountWidePreview()));
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

    await waitFor(() => {
      expect(screen.getByText("Self-work sample · 12 pairs · mean delta +2")).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/moderation/cohort?targetAccountId=${miraId}&sampleStartedAt=${encodeURIComponent(startedAtInstant)}&sampleEndedAt=${encodeURIComponent(endedAtInstant)}`,
      { credentials: "same-origin" },
    );
    expect(screen.getByText(`Previewed mira · all repositories · ${startedAt} to ${endedAt}`)).toBeInTheDocument();
    expect(screen.getByText("Outsider settlement sample · 3 pairs · mean delta −1")).toBeInTheDocument();
    expect(screen.getByText("Difference between means +3")).toBeInTheDocument();
    expect(screen.getByText(`This cohort is below the ${MINIMUM_CALIBRATION_SAMPLE_SIZE}-pair minimum, so opening the audit will be refused.`)).toBeInTheDocument();
  });

  it("previews a cohort with an empty outsider sample and no difference figure", async () => {
    const fetchMock = vi.fn().mockResolvedValue(cohortResponse({
      targetAccountId: miraId,
      repositoryId: null,
      sampleStartedAt: startedAtInstant,
      sampleEndedAt: endedAtInstant,
      comparison: {
        selfWork: { count: 12, meanDelta: 2, medianDelta: 2 },
        outsider: { count: 0, meanDelta: 0, medianDelta: 0 },
        differenceBetweenMeans: null,
      },
      meetsMinimumSampleSize: false,
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

    await waitFor(() => {
      expect(screen.getByRole("region", { name: "Cohort preview" })).toBeInTheDocument();
    });
    expect(screen.getByText("Self-work sample · 12 pairs · mean delta +2")).toBeInTheDocument();
    expect(screen.getByText("Outsider settlement sample · 0 pairs · mean delta 0")).toBeInTheDocument();
    expect(screen.queryByText(/Difference between means [+\d−]/)).not.toBeInTheDocument();
  });

  it("scopes the preview to the chosen repository and states a met sample floor", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          preview: {
            targetAccountId: miraId,
            repositoryId,
            sampleStartedAt: startedAtInstant,
            sampleEndedAt: endedAtInstant,
            comparison: { ...comparison(), outsider: { count: 11, meanDelta: -1, medianDelta: -1 } },
            meetsMinimumSampleSize: true,
          },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    fireEvent.change(screen.getByLabelText("Repository scope"), { target: { value: repositoryId } });
    fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

    await waitFor(() => {
      expect(
        screen.getByText(`Both samples meet the ${MINIMUM_CALIBRATION_SAMPLE_SIZE}-pair minimum.`),
      ).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/moderation/cohort?targetAccountId=${miraId}&repositoryId=${repositoryId}&sampleStartedAt=${encodeURIComponent(startedAtInstant)}&sampleEndedAt=${encodeURIComponent(endedAtInstant)}`,
      { credentials: "same-origin" },
    );
    expect(screen.getByText(`Previewed mira · overflow/ledger · ${startedAt} to ${endedAt}`)).toBeInTheDocument();
  });

  it("drops a stale cohort preview when the audit target changes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => cohortResponse(accountWidePreview())));
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    await previewAccountWideCohort();
    chooseTarget(nilsId);

    expect(screen.queryByRole("region", { name: "Cohort preview" })).toBeNull();
    expect(screen.queryByText("Self-work sample · 12 pairs · mean delta +2")).toBeNull();
  });

  it("drops a stale cohort preview when the repository scope changes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => cohortResponse(accountWidePreview())));
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    await previewAccountWideCohort();
    fireEvent.change(screen.getByLabelText("Repository scope"), { target: { value: repositoryId } });

    expect(screen.queryByRole("region", { name: "Cohort preview" })).toBeNull();
    expect(screen.queryByText("Self-work sample · 12 pairs · mean delta +2")).toBeNull();
  });

  it("drops a stale cohort preview when the sample window start changes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => cohortResponse(accountWidePreview())));
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    await previewAccountWideCohort();
    fireEvent.change(screen.getByLabelText("Sample window start (UTC)"), { target: { value: "2026-01-15T00:00" } });

    expect(screen.queryByRole("region", { name: "Cohort preview" })).toBeNull();
    expect(screen.queryByText("Self-work sample · 12 pairs · mean delta +2")).toBeNull();
  });

  it("drops a stale cohort preview when the sample window end changes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => cohortResponse(accountWidePreview())));
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    await previewAccountWideCohort();
    fireEvent.change(screen.getByLabelText("Sample window end (UTC)"), { target: { value: "2026-03-01T00:00" } });

    expect(screen.queryByRole("region", { name: "Cohort preview" })).toBeNull();
    expect(screen.queryByText("Self-work sample · 12 pairs · mean delta +2")).toBeNull();
  });

  it("restores a preview that is fetched again for the same selection", async () => {
    const fetchMock = vi.fn(async () => cohortResponse(accountWidePreview()));
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    await previewAccountWideCohort();
    fireEvent.change(screen.getByLabelText("Sample window end (UTC)"), { target: { value: "2026-03-01T00:00" } });
    expect(screen.queryByRole("region", { name: "Cohort preview" })).toBeNull();

    fireEvent.change(screen.getByLabelText("Sample window end (UTC)"), { target: { value: endedAt } });
    fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Self-work sample · 12 pairs · mean delta +2")).toBeInTheDocument();
    });
  });

  it("disables cohort controls while a preview is in flight and restores them afterward", async () => {
    let resolveResponse: ((response: Response) => void) | undefined;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    })));
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    const controls = ["Audit target", "Repository scope", "Sample window start (UTC)", "Sample window end (UTC)"]
      .map((label) => screen.getByLabelText(label));
    for (const control of controls) {
      expect(control).toBeEnabled();
    }
    fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

    expect(screen.getByRole("status")).toHaveTextContent("Loading the cohort preview…");
    for (const control of controls) {
      expect(control).toBeDisabled();
    }

    resolveResponse?.(cohortResponse(accountWidePreview()));

    await waitFor(() => {
      expect(screen.getByRole("region", { name: "Cohort preview" })).toBeVisible();
    });
    for (const control of controls) {
      expect(control).toBeEnabled();
    }
  });

  it("keeps the form usable when a 200 response carries a preview it cannot read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => cohortResponse({ targetAccountId: miraId, repositoryId: null, meetsMinimumSampleSize: true })),
    );
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "The cohort preview could not be read. Check the sample window and try again.",
      );
    });
    expect(screen.queryByRole("region", { name: "Cohort preview" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open audit" })).toBeEnabled();
  });

  it("refuses a preview whose difference between means is not a number", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => cohortResponse({
        targetAccountId: miraId,
        repositoryId: null,
        sampleStartedAt: startedAtInstant,
        sampleEndedAt: endedAtInstant,
        comparison: {
          selfWork: { count: 3, meanDelta: 1, medianDelta: 1 },
          outsider: { count: 12, meanDelta: 0, medianDelta: 0 },
          differenceBetweenMeans: "3",
        },
        meetsMinimumSampleSize: false,
      })),
    );
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    fireEvent.click(screen.getByRole("button", { name: "Preview cohort" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "The cohort preview could not be read. Check the sample window and try again.",
      );
    });
    expect(screen.queryByRole("region", { name: "Cohort preview" })).toBeNull();
  });

  it("disables opening a second audit for a target that already has one and says why", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(nilsId);
    chooseWindow();
    writeReason("The outsider sample looks generous.");

    expect(screen.getByRole("button", { name: "Open audit" })).toBeDisabled();
    expect(screen.getByText("An audit is already open for nils. Resolve it before opening another.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open audit" }));
    expect(fetchMock).not.toHaveBeenCalled();

    chooseTarget(miraId);
    expect(screen.getByRole("button", { name: "Open audit" })).toBeEnabled();
    expect(
      screen.queryByText("An audit is already open for nils. Resolve it before opening another."),
    ).not.toBeInTheDocument();
  });

  it.each([
    ["INSUFFICIENT_SAMPLES", `At least ${MINIMUM_CALIBRATION_SAMPLE_SIZE} self-work and ${MINIMUM_CALIBRATION_SAMPLE_SIZE} outsider-settlement pairs are required. Widen the sample window or choose all repositories, then preview again.`],
    ["INVALID_INPUT", "Check the audit target, repository, sample window bounds, and reason, then try again."],
    ["INTERNAL_ERROR", "Unable to process moderation request."],
    [null, "Overflow did not say whether the audit was opened. Reload this page and check the open audits before trying again."],
  ])("explains a %s answer, null being a proxy's page, when the audit is not opened", async (code, message) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(code === null
      ? new Response("<html><body><h1>504 Gateway Time-out</h1></body></html>", { status: 504 })
      : Response.json({ error: { code, message: "Unable to process moderation request." } }, { status: code === "INTERNAL_ERROR" ? 500 : 422 })));
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    writeReason("The self-work sample settles well above the outsider sample.");
    fireEvent.click(screen.getByRole("button", { name: "Open audit" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(message);
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("shows a connection message when the request cannot be sent", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    writeReason("The self-work sample settles well above the outsider sample.");
    fireEvent.click(screen.getByRole("button", { name: "Open audit" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "The audit could not reach Overflow. Check your connection and try again.",
      );
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("opens the audit without a preview, reports the target and refreshes the queue", async () => {
    let resolveResponse: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    writeReason("The self-work sample settles well above the outsider sample.");
    fireEvent.click(screen.getByRole("button", { name: "Open audit" }));

    expect(screen.getByRole("status")).toHaveTextContent("Opening the audit for mira…");
    expect(screen.getByRole("button", { name: "Open audit" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Preview cohort" })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledWith("/api/moderation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        targetAccountId: miraId,
        sampleStartedAt: startedAtInstant,
        sampleEndedAt: endedAtInstant,
        reason: "The self-work sample settles well above the outsider sample.",
      }),
    });

    chooseTarget(nilsId);
    expect(screen.getByLabelText("Audit target")).toHaveValue(nilsId);
    expect(screen.getByRole("status")).toHaveTextContent("Opening the audit for mira…");

    resolveResponse?.(new Response(JSON.stringify({ audit: { id: auditId } }), { status: 201 }));

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("An audit is open for mira.");
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("sends the chosen repository with the opened audit", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ audit: { id: auditId } }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<OpenAuditForm candidates={candidates} repositories={repositories} />);

    chooseTarget(miraId);
    chooseWindow();
    fireEvent.change(screen.getByLabelText("Repository scope"), { target: { value: repositoryId } });
    writeReason("The self-work sample settles well above the outsider sample.");
    fireEvent.click(screen.getByRole("button", { name: "Open audit" }));

    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith("/api/moderation", expect.objectContaining({
      body: JSON.stringify({
        targetAccountId: miraId,
        repositoryId,
        sampleStartedAt: startedAtInstant,
        sampleEndedAt: endedAtInstant,
        reason: "The self-work sample settles well above the outsider sample.",
      }),
    }));
  });
});

describe("moderation page open-audit section", () => {
  it.each([
    ["as self_work_pair_count", "The audit targets could not be loaded."],
    ["from registered_repositories", "The audit repositories could not be loaded."],
  ])("preserves populated moderation sections when %s fails", async (failedQuery, message) => {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const query = strings.join("?");
      if (query.includes(failedQuery)) throw new Error("Statement timeout");
      return populatedModerationRows(query);
    });

    render(await ModerationPage());

    expect(within(screen.getByRole("region", { name: "Open audits" })).getByText("audited-member")).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Audit actions for audited-member" })).getByRole("button", { name: "Dismiss audit" })).toBeEnabled();
    expect(within(screen.getByRole("region", { name: "Recalibration plans and reactivation" })).getByText("recalibrating-member")).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Enforcement history" })).getByText(/A confirmed calibration pattern/)).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Moderators" })).getByText("existing-moderator")).toBeVisible();
    expect(screen.getByText(message)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open audit" })).toBeNull();
  });

  it("keeps audit targeting usable and reports failed existing sections when the old query group fails", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const query = strings.join("?");
      if (query.includes("from calibration_audits") && !query.includes("as self_work_pair_count")) {
        throw new Error("Audit queue unavailable");
      }
      return populatedModerationRows(query);
    });

    render(await ModerationPage());

    expect(screen.getByRole("option", { name: "mira · 12 self-work · 30 outsider settlements" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "overflow/ledger" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open audit" })).toBeEnabled();
    expect(screen.getByText("The audit queue could not be loaded.")).toBeVisible();
    expect(screen.getByText("The recalibrating accounts could not be loaded.")).toBeVisible();
    expect(screen.getByText("The enforcement history could not be loaded.")).toBeVisible();
    expect(screen.getByText("The moderators could not be loaded.")).toBeVisible();
    expect(screen.queryByText("No accounts are recalibrating.")).toBeNull();
    expect(screen.queryByText("No enforcement events are recorded.")).toBeNull();
  });

  it("offers the open-audit form above an empty audit queue", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const query = strings.join("?");
      if (query.includes("as self_work_pair_count")) {
        return [{
          id: miraId,
          github_login: "mira", github_user_id: 101,
          enforcement_state: "ACTIVE",
          self_work_pair_count: 12,
          outsider_pair_count: 30,
          open_audit_id: null,
        }];
      }
      if (query.includes("from registered_repositories")) {
        return [{ id: repositoryId, owner_name: "overflow/ledger" }];
      }
      return [];
    });

    render(await ModerationPage());

    expect(screen.getByText("No account audits are open.")).toBeVisible();
    const section = screen.getByRole("region", { name: "Open a calibration audit" });
    expect(section).toHaveClass("surface");
    expect(within(section).getByRole("heading", { level: 2 })).toHaveAttribute("id", "open-audit-heading");
    expect(within(section).getByRole("option", { name: "mira · 12 self-work · 30 outsider settlements" })).toBeInTheDocument();
    expect(within(section).getByRole("option", { name: "overflow/ledger" })).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "Open audit" })).toBeEnabled();

    const headings = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    expect(headings.slice(0, 2)).toEqual(["Open a calibration audit", "No account audits are open."]);
  });

  it("reads each open audit's settled sample size with the plural its count takes", async () => {
    const auditedRow = {
      id: auditId, target_account_id: nilsId, target_login: "audited-member", reporter_login: "existing-moderator",
      repository_name: null, state: "OPEN", prior_enforcement_state: "WARNED", opened_at: startedAtInstant,
      sample_started_at: startedAtInstant, sample_ended_at: endedAtInstant, settled_sample_size: 1,
      cohort_definition: {}, cohort_statistics: comparison(),
    };
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const query = strings.join("?");
      if (query.includes("from calibration_audits")) {
        return [
          auditedRow,
          { ...auditedRow, id: "audit-6", target_login: "second-member", settled_sample_size: 2, repository_name: "co-op/harbour" },
        ];
      }
      return populatedModerationRows(query);
    });

    render(await ModerationPage());

    const queue = screen.getByRole("region", { name: "Open audits" });
    expect(within(queue).queryByText(/· 1 settled pairs ·/)).not.toBeInTheDocument();
    expect(within(queue).getByText(/· 1 settled pair · all repositories/)).toBeVisible();
    expect(within(queue).getByText(/· 2 settled pairs · co-op\/harbour/)).toBeVisible();
  });

  it("replaces the form with a readable message when the audit targets cannot be loaded", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join("?").includes("as self_work_pair_count")) {
        throw new Error("Audit candidate query unavailable");
      }
      return [];
    });

    render(await ModerationPage());

    expect(screen.getByText("The audit targets could not be loaded.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open audit" })).toBeNull();
  });
});

function populatedModerationRows(query: string) {
  if (query.includes("as self_work_pair_count")) {
    return [{ id: miraId, github_login: "mira", github_user_id: 101, enforcement_state: "ACTIVE", self_work_pair_count: 12, outsider_pair_count: 30, open_audit_id: null }];
  }
  if (query.includes("from registered_repositories")) {
    return [{ id: repositoryId, owner_name: "overflow/ledger" }];
  }
  if (query.includes("from calibration_audits")) {
    return [{
      id: auditId, target_account_id: nilsId, target_login: "audited-member", reporter_login: "existing-moderator",
      repository_name: null, state: "OPEN", prior_enforcement_state: "WARNED", opened_at: startedAtInstant,
      sample_started_at: startedAtInstant, sample_ended_at: endedAtInstant, settled_sample_size: 12,
      cohort_definition: {}, cohort_statistics: comparison(),
    }];
  }
  if (query.includes("from moderation_events")) {
    return [{
      id: "event-1", target_account_id: nilsId, target_login: "audited-member", actor_login: "existing-moderator",
      prior_state: "UNDER_AUDIT", new_state: "WARNED", reason: "A confirmed calibration pattern",
      recalibration_plan: null, created_at: startedAtInstant,
    }];
  }
  if (query.includes("where enforcement_state = 'RECALIBRATING'")) {
    return [{ id: "recalibrating-1", github_login: "recalibrating-member", confirmed_miscalibration_count: 2 }];
  }
  if (query.includes("where role = 'MODERATOR'")) {
    return [{ id: "moderator-1", github_user_id: 42, github_login: "existing-moderator" }];
  }
  return [];
}

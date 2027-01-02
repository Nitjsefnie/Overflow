"use client";

import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import {
  addOpeningLabel, clearLabelSelections, createFormState, hasCompleteCatalog, isNamed, isPointValue, labelOptions,
  removeOpeningLabel, repeatedLabel, toCatalogInput, toRegistrationInput, updateActualLabel, updateOpeningLabel,
  type RepositoryFormState, type RepositoryFormValues,
} from "@/components/repository-form-state";
import { PendingButton } from "@/components/pending-button";
import { refusalText } from "@/components/refusal-text";
import type { ClaimPathVerdict } from "@/lib/domain/claim-path";
import { DONE_WHEN_RULE } from "@/lib/domain/listing-rule";
import { unknownOutcome } from "@/lib/http/unknown-outcome";
import { plural } from "@/lib/plural";
import { gitLabProjectPath, isGitLabProjectShape, parseSingleRepository } from "@/lib/repositories/form-reference";
import { RegistrationAppHelp, RegistrationAppAlternative, type RegistrationAppDisplayProps } from "@/components/registration-app-guidance";

type Feedback = { kind: "error" | "success"; message: ReactNode; code?: string; claimHelp?: ReactNode } | null;

/** The route's refusal for a stored authorization GitHub reports as unable to administer webhooks. */
const WEBHOOK_SCOPE_REQUIRED_CODE = "GITHUB_WEBHOOK_SCOPE_REQUIRED";

type LabelsStatus = "idle" | "loading" | "ready" | "error";

type IdentitiesStatus = "idle" | "loading" | "ready" | "error";

type ForgeProvider = "github" | "gitlab";

/** The fields of a linked identity the form needs; never a token. */
type ForgeIdentityOption = {
  id: string;
  instanceUrl: string;
  forgeLogin: string;
};

type RepositoryFormProps = RegistrationAppDisplayProps & {
  initialValues?: RepositoryFormValues;
  /** `registration` registers a new repository (POST); `catalog-change` submits a
   * replacement catalog for one registered repository (PATCH), both editing the same
   * catalog fields; settled work keeps its price. */
  variant?: "registration" | "catalog-change";
  /** The repositories `catalog-change` offers, each with its current catalog. */
  catalogs?: RepositoryFormValues[];
  chosenCatalog?: string;
  /** Webhook-administration sign-in, offered at the OAuth gate or scope refusal. */
  reauthorizeAction?: () => Promise<void>;
  /** Public-identity sign-in returning to this page for App registration. */
  appSignInAction?: () => Promise<void>;
  /** JWT hint gates only OAuth-hook registration; absent means ungated. */
  canAdministerGitHubWebhooks?: boolean;
};

// Labels start empty: registration creates no labels, so a
// catalog may only pick labels the repository already has. The selectboxes are
// fed from the labels route once the repository reference is complete.
const defaultValues: RepositoryFormValues = {
  repositoryUrl: "",
  openingName: "Opening labels",
  actualName: "Result labels",
  openingLabels: [
    { label: "", comparisonPoints: 3, reservePoints: 3 },
    { label: "", comparisonPoints: 6, reservePoints: 6 },
    { label: "", comparisonPoints: 9, reservePoints: 9 },
  ],
  actualLabels: Array.from({ length: 10 }, (_, index) => ({
    label: "",
    points: index + 1,
  })),
};

// One labels read per settled reference: the quiet period the repository reference must stay
// unchanged before the form reads its labels, so typing does not fire one request per keystroke.
const labelsFetchDebounceMs = 300;

const gitlabIntro = "You need a GitLab identity linked with a token that has the api scope, and the Maintainer role on the project. You choose two lists of labels: one offers an issue at a price, the other sets the final points.";

const copy = {
  registration: {
    formLabel: "Register one repository",
    eyebrow: "Explicit registration",
    heading: "Register one repository",
    intro: "You need GitHub administrator permission for this one repository. You choose two lists of labels: one offers an issue at a price, the other sets the final points.",
    submit: "Register repository",
    submitting: "Registering…",
    failure: unknownOutcome("the repository was registered", "the registered repositories on your dashboard"),
  },
  "catalog-change": {
    formLabel: "Change a repository's difficulty catalog",
    eyebrow: "Catalog change",
    heading: "Change a repository's difficulty catalog",
    intro: "A repository's catalog is its opening labels and its result labels. Choose one of your repositories, change what you need and save. Work that is already settled keeps its price; the new catalog counts for issues closed from now on. To change the catalog of a GitLab project, use the API.",
    submit: "Save catalog",
    submitting: "Saving…",
    failure: unknownOutcome("the catalog change was saved", "the repository's catalog on your dashboard"),
  },
} as const;

export function RepositoryForm({
  variant = "registration",
  catalogs = [],
  chosenCatalog,
  initialValues = catalogs.find((catalog) => catalog.repositoryUrl === chosenCatalog) ?? defaultValues,
  reauthorizeAction,
  appSignInAction,
  canAdministerGitHubWebhooks,
  registrationAppConfigured = false,
  registrationAppInstall = null,
}: RepositoryFormProps) {
  const catalogHelpId = useId();
  const nextOpeningRowId = useRef(initialValues.openingLabels.length);
  const [values, setValues] = useState<RepositoryFormState>(() => createFormState(initialValues));
  const [currentCatalogs, setCurrentCatalogs] = useState(catalogs);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isCatalogChange = variant === "catalog-change";
  const text = isCatalogChange ? copy["catalog-change"] : copy.registration;
  const [provider, setProvider] = useState<ForgeProvider>("github");
  const [registrationMethod, setRegistrationMethod] = useState<"oauth_hook" | "app">("oauth_hook");
  const appRegistration = registrationAppConfigured && !isCatalogChange && provider === "github" && registrationMethod === "app";
  const [instanceUrl, setInstanceUrl] = useState("");
  const [project, setProject] = useState("");
  const [gitlabIdentities, setGitlabIdentities] = useState<ForgeIdentityOption[]>([]);
  const [identitiesStatus, setIdentitiesStatus] = useState<IdentitiesStatus>("idle");
  const identitiesSequence = useRef(0);
  const identitiesRequested = useRef(false);
  const reference = parseSingleRepository(values.repositoryUrl);
  const glabInstance = (instanceUrl || "https://gitlab.com").replace(/\/$/, "");
  const glabProject = gitLabProjectPath(project, glabInstance);
  const referenceKey = reference === null ? null : `${reference.owner}/${reference.name}`;
  const referenceOwner = reference?.owner;
  const referenceName = reference?.name;
  const [catalogLabels, setCatalogLabels] = useState<string[]>([]);
  const [labelsStatus, setLabelsStatus] = useState<LabelsStatus>("idle");
  const [labelsRefusal, setLabelsRefusal] = useState<ReactNode>(null);
  const [marksMissing, setMarksMissing] = useState(false);
  const labelsSequence = useRef(0);
  const lastReferenceKey = useRef<string | null | undefined>(undefined);

  /**
   * The reference the labels read is about, whichever forge it names: one settled
   * key and one URL for the effect below. A forge switch changes the vocabulary too,
   * so it clears the catalog selections exactly as an edited reference does.
   */
  const labelsRequest = useMemo<{ key: string; url: string } | null>(() => {
    if (provider === "gitlab") {
      if (instanceUrl === "" || !isGitLabProjectShape(project)) {
        return null;
      }
      const submitted = project.trim();
      return {
        key: `gitlab ${instanceUrl} ${submitted}`,
        url: `/api/repositories/labels?provider=gitlab&instance=${encodeURIComponent(instanceUrl)}&project=${encodeURIComponent(submitted)}`,
      };
    }
    if (referenceOwner === undefined || referenceName === undefined) {
      return null;
    }
    return {
      key: referenceKey!,
      url: `/api/repositories/labels?owner=${encodeURIComponent(referenceOwner)}&name=${encodeURIComponent(referenceName)}`,
    };
  }, [provider, instanceUrl, project, referenceKey, referenceOwner, referenceName]);

  // Read identities once on first GitLab selection. Loading and failure stay
  // distinct from an account without identities; a reload retries a failure.
  useEffect(() => {
    if (provider !== "gitlab" || identitiesRequested.current) {
      return;
    }
    identitiesRequested.current = true;
    const sequence = ++identitiesSequence.current;
    setIdentitiesStatus("loading");
    (async () => {
      try {
        const response = await fetch("/api/forge-identities", { credentials: "same-origin" });
        if (!response.ok) {
          throw new Error(`The forge identities request failed with HTTP ${response.status}.`);
        }
        const body = (await response.json().catch(() => null)) as { identities?: unknown } | null;
        const identities = Array.isArray(body?.identities) ? body.identities : [];
        if (identitiesSequence.current !== sequence) {
          return;
        }
        setGitlabIdentities(
          identities.filter((entry): entry is ForgeIdentityOption & { provider: string } =>
            typeof entry === "object" && entry !== null
            && typeof (entry as { id?: unknown }).id === "string"
            && typeof (entry as { instanceUrl?: unknown }).instanceUrl === "string"
            && typeof (entry as { forgeLogin?: unknown }).forgeLogin === "string"
            && typeof (entry as { provider?: unknown }).provider === "string",
          ).filter((entry) => entry.provider === "gitlab")
            .map(({ id, instanceUrl: url, forgeLogin }) => ({ id, instanceUrl: url, forgeLogin })),
        );
        setIdentitiesStatus("ready");
      } catch {
        if (identitiesSequence.current === sequence) {
          setGitlabIdentities([]);
          setIdentitiesStatus("error");
        }
      }
    })();
  }, [provider]);

  // Read labels once the reference settles. A reference change clears the
  // selections and cancels the debounce; sequence checks discard stale reads.
  // Initial selections survive mount for initialValues callers on either forge.
  useEffect(() => {
    if (lastReferenceKey.current !== undefined && lastReferenceKey.current !== labelsRequest?.key) {
      setValues((current) => clearLabelSelections(current));
      setCatalogLabels([]);
    }
    lastReferenceKey.current = labelsRequest?.key;

    const sequence = ++labelsSequence.current;
    if (labelsRequest === null) {
      setCatalogLabels([]);
      setLabelsStatus("idle");
      return;
    }

    setLabelsStatus("loading");
    setLabelsRefusal(null);
    const timer = setTimeout(() => {
      fetch(labelsRequest.url, { credentials: "same-origin" })
        .then(async (response) => {
          const body = (await response.json().catch(() => null)) as { labels?: unknown; error?: { message?: string } } | null;
          if (!response.ok) {
            if (labelsSequence.current === sequence) setLabelsRefusal(refusalText(body?.error, null));
            throw new Error(`The labels request failed with HTTP ${response.status}.`);
          }
          if (body === null || !Array.isArray(body.labels) || body.labels.some((label) => typeof label !== "string")) {
            throw new Error("The labels response was not understood.");
          }
          return body.labels as string[];
        })
        .then((labels) => {
          if (labelsSequence.current !== sequence) {
            return;
          }
          setCatalogLabels(labels);
          // A label the repository no longer has is not in the list, so its entry has to be picked anew.
          setValues((current) => clearLabelSelections(current, labels));
          setLabelsStatus("ready");
        })
        .catch(() => {
          if (labelsSequence.current !== sequence) {
            return;
          }
          setCatalogLabels([]);
          setLabelsStatus("error");
        });
    }, labelsFetchDebounceMs);
    return () => clearTimeout(timer);
  }, [labelsRequest]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFeedback(null);
    if (provider === "gitlab") {
      // Mirror the server refusals without treating pending or failed reads
      // as missing identities. Linking on another page requires a reload.
      if (identitiesStatus === "loading" || identitiesStatus === "idle") {
        setFeedback({
          kind: "error",
          message: "Still reading your linked GitLab identities. Submit again in a moment.",
        });
        return;
      }
      if (identitiesStatus === "error") {
        setFeedback({
          kind: "error",
          message: "Overflow could not read your linked GitLab identities. Reload the page and try again.",
        });
        return;
      }
      if (gitlabIdentities.length === 0) {
        setFeedback({
          kind: "error",
          message: "No linked GitLab identity is available. Link one on the dashboard's Forge identities page, then reload this page and register again.",
        });
        return;
      }
      if (instanceUrl === "") {
        setFeedback({ kind: "error", message: "Choose the GitLab instance to register through." });
        return;
      }
      if (!isGitLabProjectShape(project)) {
        setFeedback({
          kind: "error",
          message: "Submit the GitLab project as a positive numeric id or a path with namespace.",
        });
        return;
      }
    } else if (reference === null) {
      setFeedback({ kind: "error", message: isCatalogChange ? "Choose one of your repositories." : "Enter one owner/name or one GitHub repository URL." });
      return;
    }
    if (!hasCompleteCatalog(values)) {
      const form = event.currentTarget;
      flushSync(() => {
        setMarksMissing(true);
        setFeedback({ kind: "error", message: "Choose a label and points for every entry." });
      });
      form.querySelector<HTMLElement>('[aria-invalid="true"]:enabled')?.focus();
      return;
    }
    setMarksMissing(false);
    const repeated = repeatedLabel(values);
    if (repeated !== undefined) {
      setFeedback({ kind: "error", message: `The label "${repeated}" is picked more than once. Each label can stand in only one entry of the two lists.` });
      return;
    }

    setIsSubmitting(true);
    try {
      const body = provider === "gitlab"
        ? {
            provider: "gitlab",
            instanceUrl,
            project: project.trim(),
            repositoryUrl: project.trim(),
            ...toCatalogInput(values),
          }
        : { ...toRegistrationInput(values), ...(appRegistration ? { registrationMethod: "app" } : {}) };
      const response = await fetch("/api/repositories", {
        method: isCatalogChange ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(body),
      });
      const responseBody = (await response.json().catch(() => null)) as RegistrationResponse | null;
      if (!response.ok) {
        setFeedback({
          kind: "error",
          message: refusalText(responseBody?.error, text.failure),
          code: responseBody?.error?.code,
        });
        return;
      }

      const ownerName = responseBody?.repository?.ownerName
        ?? (provider === "gitlab" ? project.trim() : values.repositoryUrl.trim());
      if (isCatalogChange) {
        setCurrentCatalogs((current) => current.map((catalog) =>
          catalog.repositoryUrl === values.repositoryUrl ? toRegistrationInput(values) : catalog));
        setFeedback({ kind: "success", message: catalogChangeMessage(ownerName, responseBody?.changed, responseBody?.versionNumber) });
        return;
      }
      setFeedback({
        kind: "success",
        message: registrationMessage(ownerName, responseBody?.initialImportScheduled),
        claimHelp: claimHelp(responseBody?.claimPath, provider),
      });
    } catch {
      setFeedback({ kind: "error", message: text.failure });
    } finally {
      setIsSubmitting(false);
    }
  }

  function chooseCatalog(repositoryUrl: string) {
    const catalog = currentCatalogs.find((entry) => entry.repositoryUrl === repositoryUrl)!;
    // The labels effect clears the selections of a changed reference; these belong to the new one.
    lastReferenceKey.current = undefined;
    nextOpeningRowId.current = catalog.openingLabels.length;
    setValues(createFormState(catalog));
    setMarksMissing(false);
    setFeedback(null);
  }

  const missing = (present: boolean) => ({ "aria-invalid": (marksMissing && !present) || undefined });

  function removeRow(event: MouseEvent<HTMLButtonElement>, index: number) {
    const rows = event.currentTarget.closest("fieldset")!;
    flushSync(() => removeOpeningLabel(setValues, index));
    // The last button of the fieldset adds a label.
    const buttons = rows.querySelectorAll("button");
    (buttons[index]!.disabled ? buttons[buttons.length - 1]! : buttons[index]!).focus();
  }

  // Only OAuth-hook registration needs the webhook-administration hint.
  const githubGated = !isCatalogChange && provider === "github" && !appRegistration && canAdministerGitHubWebhooks === false;
  const offersAppSignIn = appRegistration && appSignInAction !== undefined;
  const offersReauthorization = provider === "github" && !appRegistration && reauthorizeAction !== undefined
    && (githubGated || (feedback?.kind === "error" && feedback.code === WEBHOOK_SCOPE_REQUIRED_CODE));

  const registrationForm = (
    <form id={isCatalogChange ? "catalog-change" : undefined} className="repository-form surface shadow-offset" aria-label={text.formLabel} onSubmit={submit} noValidate>
      <div className="form-intro">
        <p className="eyebrow">{text.eyebrow}</p>
        <h1>{text.heading}</h1>
        <p>{!isCatalogChange && provider === "gitlab" ? gitlabIntro : text.intro}</p>
      </div>

      {!isCatalogChange ? (
        <label className="field">
          <span>GitHub or GitLab</span>
          <select
            name="forge"
            value={provider}
            onChange={(event) => setProvider(event.target.value === "gitlab" ? "gitlab" : "github")}
            required
          >
            <option value="github">GitHub</option>
            <option value="gitlab">GitLab</option>
          </select>
        </label>
      ) : null}

      {registrationAppConfigured && !isCatalogChange && provider === "github" ? (
        <label className="field">
          <span>GitHub registration method</span>
          <select
            value={registrationMethod}
            onChange={(event) => {
              setRegistrationMethod(event.target.value === "app" ? "app" : "oauth_hook");
              setFeedback(null);
            }}
          >
            <option value="oauth_hook">Overflow adds a webhook (needs permission to manage webhooks)</option>
            <option value="app">Install our GitHub App (read-only)</option>
          </select>
        </label>
      ) : null}
      {appRegistration ? <RegistrationAppHelp install={registrationAppInstall} /> : null}
      {!isCatalogChange ? <p className="field-help">Start with one small, self-contained issue priced at 1 to 3 points.</p> : null}
      {provider === "gitlab" ? (
        <>
          <div className="form-grid">
            <label className="field">
              <span>Instance</span>
              <select
                name="instanceUrl"
                value={instanceUrl}
                onChange={(event) => setInstanceUrl(event.target.value)}
                required
              >
                <option value="" disabled>Select an instance</option>
                {gitlabIdentities.map((identity) => (
                  <option key={identity.id} value={identity.instanceUrl}>
                    {identity.instanceUrl} ({identity.forgeLogin})
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Project</span>
              <input
                name="project"
                value={project}
                onChange={(event) => setProject(event.target.value)}
                placeholder="Project id, group/project or address"
                required
              />
            </label>
          </div>
          {project.trim() !== "" && !isGitLabProjectShape(project) ? (
            <p className="field-help">Submit the GitLab project as a positive numeric id or a path with namespace.</p>
          ) : null}
        </>
      ) : githubGated ? (
        <section className="form-intro" aria-labelledby="webhook-administration-required-heading">
          <h2 id="webhook-administration-required-heading">Webhook administration required</h2>
          <p>
            Registering a GitHub repository creates Overflow&apos;s webhook on it, which needs the GitHub{" "}
            <code>admin:repo_hook</code> permission. This session does not carry that permission for GitHub: the
            sign-in behind it granted public identity only, or it predates Overflow recording what GitHub granted.
            Authorize webhook administration with the same GitHub account below and you return to this page with
            the registration form; GitHub keeps the account and adds the grant to whatever it already holds.
            Registering a GitLab project needs no GitHub permission — choose GitLab above.
          </p>
          {registrationAppConfigured ? <RegistrationAppAlternative install={registrationAppInstall} /> : null}
        </section>
      ) : isCatalogChange ? (
        <label className="field">
          <span>GitHub repository</span>
          <select name="repositoryUrl" value={values.repositoryUrl} onChange={(event) => chooseCatalog(event.target.value)} required>
            <option value="" disabled>Select a repository</option>
            {currentCatalogs.map(({ repositoryUrl }) => <option key={repositoryUrl} value={repositoryUrl}>{repositoryUrl}</option>)}
          </select>
        </label>
      ) : (
        <label className="field">
          <span>GitHub repository</span>
          <input
            name="repositoryUrl"
            value={values.repositoryUrl}
            onChange={(event) => setValues((current) => ({ ...current, repositoryUrl: event.target.value }))}
            placeholder="owner/repository or https://github.com/owner/repository"
            autoComplete="url"
            required
          />
        </label>
      )}

      {githubGated ? null : (
        <>
          <div className="form-grid">
            <label className="field">
              <span>Name of the opening labels</span>
              <input
                value={values.openingName}
                {...missing(isNamed(values.openingName))}
                onChange={(event) => setValues((current) => ({ ...current, openingName: event.target.value }))}
                required
              />
            </label>
            <label className="field">
              <span>Name of the result labels</span>
              <input
                value={values.actualName}
                {...missing(isNamed(values.actualName))}
                onChange={(event) => setValues((current) => ({ ...current, actualName: event.target.value }))}
                required
              />
            </label>
          </div>

          {labelsStatus === "error" && provider === "github" && reference !== null ? (
            <p className="labels-fetch-error" role="alert">
              Overflow could not read the labels of {reference.owner}/{reference.name}. {labelsRefusal
                ?? "Check that the repository is public and that the owner and name are correct."} {isCatalogChange ? "Reload the page" : "Edit the GitHub repository field"} to try again.
            </p>
          ) : null}
          {labelsStatus === "error" && provider === "gitlab" && instanceUrl !== "" ? (
            <p className="labels-fetch-error" role="alert">
              Overflow could not read the labels of {project.trim()} on {instanceUrl}. {labelsRefusal
                ?? "Check that the project id or path is correct and that your linked GitLab identity still has access."} Edit the Project field to try again.
            </p>
          ) : null}
          {labelsStatus === "ready" && catalogLabels.length < values.openingLabels.length + values.actualLabels.length ? (
            <p className="field-help labels-shortfall">
              This repository has {catalogLabels.length} {plural(catalogLabels.length, "label")}, and the two lists
              need {values.openingLabels.length + values.actualLabels.length} different labels (
              {values.openingLabels.length + values.actualLabels.length - catalogLabels.length} more; at least 11 with
              one opening label). Create the missing labels on {provider === "gitlab" ? "GitLab" : "GitHub"} (for
              example,{" "}
              <code>
                {provider === "gitlab"
                  ? `glab label create --name <name> --repo ${glabInstance}/${glabProject?.includes("/") ? glabProject : "<group>/<project>"}`
                  : `gh label create <name> --repo ${reference !== null ? `${reference.owner}/${reference.name}` : "<owner>/<repo>"}`}
              </code>
              ) and edit the repository field to reload them.
            </p>
          ) : null}

          <fieldset className="catalog-fieldset" aria-describedby={`${catalogHelpId}-opening`}>
            <legend>Opening labels</legend>
            <p className="field-help" id={`${catalogHelpId}-opening`}>Opening labels offer an issue: an issue carrying one is listed on the board with the comparison and reserve points that label maps to. Pick from labels the repository already has; the form lists only those.</p>
            <p className="field-help">Comparison points are the difficulty you expect; they are shown to contributors and compared with the final points. Reserve points are held from your balance while somebody works on the issue. Most repositories use the same number for both.</p>
            {isCatalogChange ? null : <p className="field-help">{DONE_WHEN_RULE}</p>}
            <div className="catalog-rows">
              {values.openingLabels.map((openingLabel, index) => (
                <div className="catalog-row" key={openingLabel.rowId}>
                  <label className="field">
                    <span>Opening label {index + 1}</span>
                    <select
                      value={openingLabel.label}
                      {...missing(isNamed(openingLabel.label))}
                      onChange={(event) => updateOpeningLabel(setValues, index, "label", event.target.value)}
                      disabled={labelsStatus !== "ready"}
                      required
                    >
                      <option value="" disabled>Select a label</option>
                      {labelOptions(catalogLabels, values, openingLabel).map((label) => (
                        <option key={label} value={label}>{label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="field compact-field">
                    <span>Comparison points for opening label {index + 1}</span>
                    <input
                      type="number"
                      min="1"
                      max="10"
                      value={Number.isNaN(openingLabel.comparisonPoints) ? "" : openingLabel.comparisonPoints}
                      {...missing(isPointValue(openingLabel.comparisonPoints))}
                      onChange={(event) =>
                        updateOpeningLabel(setValues, index, "comparisonPoints", event.target.valueAsNumber)
                      }
                      required
                    />
                  </label>
                  <label className="field compact-field">
                    <span>Reserve points for opening label {index + 1}</span>
                    <input
                      type="number"
                      min="1"
                      max="10"
                      value={Number.isNaN(openingLabel.reservePoints) ? "" : openingLabel.reservePoints}
                      {...missing(isPointValue(openingLabel.reservePoints))}
                      onChange={(event) => updateOpeningLabel(setValues, index, "reservePoints", event.target.valueAsNumber)}
                      required
                    />
                  </label>
                  <button
                    className="quiet-button"
                    type="button"
                    onClick={(event) => removeRow(event, index)}
                    disabled={values.openingLabels.length === 1}
                  >
                    Remove label {index + 1}
                  </button>
                </div>
              ))}
            </div>
            <button className="quiet-button" type="button" onClick={() => addOpeningLabel(setValues, nextOpeningRowId)}>Add opening label</button>
          </fieldset>

          <fieldset className="catalog-fieldset" aria-describedby={`${catalogHelpId}-actual`}>
            <legend>Result labels</legend>
            <p className="field-help" id={`${catalogHelpId}-actual`}>Result labels set the final points: between the closing pull request&apos;s final commit and fifteen minutes after its merge, the sponsor puts a result label on the issue, then a comment, to settle the work. Every point from 1 through 10 needs exactly one label, picked from labels the repository already has.</p>
            <div className="catalog-rows actual-catalog">
              {values.actualLabels.map((actualLabel) => (
                <div className="catalog-row actual-row" key={actualLabel.points}>
                  <label className="field">
                    <span>Result label for {actualLabel.points} point{actualLabel.points === 1 ? "" : "s"}</span>
                    <select
                      value={actualLabel.label}
                      {...missing(isNamed(actualLabel.label))}
                      onChange={(event) => updateActualLabel(setValues, actualLabel.points, event.target.value)}
                      disabled={labelsStatus !== "ready"}
                      required
                    >
                      <option value="" disabled>Select a label</option>
                      {labelOptions(catalogLabels, values, actualLabel).map((label) => (
                        <option key={label} value={label}>{label}</option>
                      ))}
                    </select>
                  </label>
                  <p className="points-stamp">{actualLabel.points} {plural(actualLabel.points, "point")}</p>
                </div>
              ))}
            </div>
          </fieldset>

          {feedback?.kind === "error" ? <p className="feedback error" role="alert">{feedback.message}</p> : null}
          {feedback?.kind === "success" ? <p className="feedback success" role="status">{feedback.message}</p> : null}
          {feedback?.claimHelp === undefined ? null : <p className="feedback pending" role="status">{feedback.claimHelp}</p>}
          <PendingButton className="action-button" type="submit" pending={isSubmitting}>
            {isSubmitting ? text.submitting : text.submit}
          </PendingButton>
        </>
      )}
    </form>
  );

  if (!offersReauthorization && !offersAppSignIn) {
    return registrationForm;
  }
  return (
    <>
      {registrationForm}
      {offersReauthorization ? (
        <form className="repository-form-remedy" action={reauthorizeAction}>
          <button className="action-button" type="submit">Authorize webhook administration on GitHub</button>
        </form>
      ) : null}
      {offersAppSignIn ? (
        <form className="repository-form-remedy" action={appSignInAction}>
          <button className="action-button" type="submit">Sign in with GitHub for App registration</button>
        </form>
      ) : null}
    </>
  );
}

type RegistrationResponse = {
  repository?: { ownerName?: string };
  initialImportScheduled?: boolean;
  claimPath?: ClaimPathVerdict;
  changed?: boolean;
  versionNumber?: number | null;
  error?: { code?: string; message?: string };
};

// Registration queues the existing issues' import: `true` promises it is coming,
// not done; `false` means the queueing itself failed and only the repair sweep
// will pick the repository up. Either way the registration stands and the sponsor is told which.
/**
 * The one success sentence for a catalog change. A change that stored a new
 * version says which one; a submission that repeated the current catalog says
 * so, because an unchanged catalog the sponsor did not ask about reads like a
 * change that silently failed. Both promise the same invariant: nothing
 * already settled is re-priced by the change.
 */
function catalogChangeMessage(ownerName: string, changed: boolean | undefined, versionNumber: number | null | undefined): string {
  if (changed === false) {
    return `That catalog already governs ${ownerName}; nothing needed to change.`;
  }
  const version = typeof versionNumber === "number" ? ` Catalog version ${versionNumber} now governs` : "The new catalog now governs";
  return `${ownerName}'s difficulty catalog was changed.${version} work whose evidence window closes after the change; work already settled keeps its price.`;
}

function registrationMessage(ownerName: string, initialImportScheduled: boolean | undefined): string {
  const message = `${ownerName} is registered. Next: put one of your opening labels on an issue.`;
  if (initialImportScheduled === undefined) return message;
  return `${message} ${initialImportScheduled
    ? "Its existing issues are being imported."
    : "Its existing issues could not be queued for import; the next repair sweep picks them up."}`;
}

/** How contributors take an issue, where the sponsor may still have to arrange it. */
function claimHelp(claimPath: RegistrationResponse["claimPath"], provider: ForgeProvider): ReactNode {
  if (claimPath !== "NO_EVIDENCE_FOUND" && claimPath !== "NOT_CHECKED") return undefined;
  if (provider === "gitlab") return "On GitLab nobody can take an issue by comment: assign contributors yourself.";
  const claimAction = <a href="https://github.com/Nitjsefnie-Actions/claim">claim action</a>;
  return claimPath === "NO_EVIDENCE_FOUND"
    ? <>Contributors cannot take issues by comment yet, as far as we can see. Add the {claimAction}, or assign them yourself.</>
    : <>Overflow could not read this repository&apos;s workflows. If contributors cannot take issues by comment yet, add the {claimAction}, or assign them yourself.</>;
}

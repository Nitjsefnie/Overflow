# Operating an Overflow instance

Reference for running a development copy or a deployment of Overflow. Using Overflow does not require any of this — the running instance is <https://overflow.nitjsefni.eu>, and [README.md](README.md) is the guide to it. `deploy/README.md` is the production deployment procedure.

## Governance: single-maintainer operation

The repository and the hosted instance at <https://overflow.nitjsefni.eu> are each operated by one person — the GitHub user account `Nitjsefnie` for the codebase, root on the deployment host for the instance — and the arrangement is a deliberate, accepted risk: no backup operator is named. [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) records the same one-maintainer shape for conduct. The codebase and the instance stay separate concerns: the codebase is the public repository `Nitjsefnie/Overflow`, and the instance is one deployment of it, which another operator can run from the same public sources by following this document and [deploy/README.md](deploy/README.md).

In the codebase, `Nitjsefnie` is the repository owner as a GitHub user account, not an organization, so there is no organization owner, and the repository has no teams, outside collaborators, or pending invitations. The same account is the sole admin collaborator, so only the maintainer can merge a pull request. There is no `CODEOWNERS` file. `main` is protected: its required status checks are `actionlint`, `verify`, `ratchet-guard`, `secret-scan` and `dependency-audit`, as recorded in [.github/required-checks.json](.github/required-checks.json), no approving review is required, and the protection rules are enforced on administrators. No version tags mark releases: `main`'s tip is the deployable revision, and [deploy/README.md](deploy/README.md) section 10 deploys a revision built from `main`. On the repository side of the ledger, `offered:` labels are set at filing by the issue owner and `settled:` labels before a merge, both ends held by the maintainer account, while the deployed instance prices settlements from those labels and comments automatically.

If the maintainer is unavailable, merges, issue triage and labelling, conduct decisions ([CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)), and settlement labelling stop; the tracker keeps accepting issues and pull requests, and CI keeps running on them. The repository is public, so the code itself is not at risk for as long as the account exists; deleting the account deletes the repository with it, because a personal account's repositories go with it (GitHub Docs, *Deleting your personal account*). Access recovery runs through GitHub's account-recovery processes, and no co-owner or organization owner exists who could grant access meanwhile. [deploy/incident-response.md](deploy/incident-response.md#account-loss-and-account-compromise) covers what to do when that account is deleted, locked by platform action or under someone else's control, including what the Overflow Ledger App's identity does and does not depend on.

In the instance, the service runs as the unprivileged `overflow` account under the systemd unit [deploy/overflow.service](deploy/overflow.service), pinned by `tests/deploy/unit-file.test.ts`, with `Restart=on-failure` and a five-second restart delay, and a start limit of five starts per 300 seconds, so a crash loop gives up in one final failure instead of restarting forever. Deploy authority and secret rotation sit with root on the deployment host: [deploy/README.md](deploy/README.md) section 10 deploys a new revision and section 11 rotates `OVERFLOW_TOKEN_ENCRYPTION_KEY`. The production environment file — the database URL, OAuth credentials, auth secret, token encryption key, webhook URLs and moderator ids — lives in `/etc/overflow/overflow.env`, owned by root. The production database is PostgreSQL on the deployment host, and [deploy/backup-restore.md](deploy/backup-restore.md) owns its backups. The moderator roster is resolved at sign-in from the `OVERFLOW_MODERATOR_GITHUB_USER_IDS` environment entry ([src/lib/moderation/roles.ts](src/lib/moderation/roles.ts)): a configured id is always promoted, a stored moderator on a live account is never demoted by absence from the list, grants made inside the product persist in the database, and changing the entry requires host access and a service restart. A member may request a correction to a priced settlement or calibration, and a moderator grants or declines it ([src/lib/overrides/service.ts](src/lib/overrides/service.ts)); the fold prices settlements automatically from GitHub labels and comments, so pricing itself needs no moderator. The contributor scoring this drives is screened for data-protection impact in [deploy/dpia-screening.md](deploy/dpia-screening.md), which records the scoring activities, the human-review routes on the sanctioning path, and the screening conclusion with its reopen triggers.

If the maintainer is unavailable, new deployments and secret rotation stop, moderator roster changes stop — they are an environment edit plus a service restart — and open settlement-correction requests wait, because only a moderator can grant or decline them; members can still sign in, file correction requests, and read the ledger ([README.md](README.md) is the guide to using the instance). Running unattended are the service itself under systemd (`Restart=on-failure`), the webhook receivers, GitHub sign-in, the reconciliation worker with its startup and recurring sweep, and automatic settlement pricing from repository labels — in every case above except a deleted account, which deletes the repository the last two read, so those two stop with it. The instance is rebuildable from the public repository by another operator following this document and [deploy/README.md](deploy/README.md); the production database exists only on the deployment host, with backups per [deploy/backup-restore.md](deploy/backup-restore.md).

## Development setup

These steps stand up a local copy of the application against a local PostgreSQL database.

1. Install Node and pnpm. `engines` in `package.json` names both versions; take Node from <https://nodejs.org/en/download>. On a minimal Debian or Ubuntu, Node also needs `apt-get install -y libatomic1`. Node 26 ships no corepack, so install pnpm with `npm install -g pnpm`; inside the checkout it changes to the pinned version by itself. The commands below run in a clone of this repository.
2. Copy `.env.example` to `.env` and replace every placeholder. For a copy on your own machine:

   | Variable | Value |
   | --- | --- |
   | `OVERFLOW_DATABASE_URL` | `postgresql://overflow:overflow_local_only@127.0.0.1:5432/overflow` for the Compose service of step 3 |
   | `OVERFLOW_APP_URL` | `http://127.0.0.1:3000` |
   | `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET` | From a GitHub OAuth app: Settings, Developer settings, OAuth Apps, New OAuth App, with the callback URL `http://127.0.0.1:3000/api/auth/callback/github`. Any text will do as long as nobody signs in; the public pages work without an app. |
   | `OVERFLOW_GITHUB_WEBHOOK_URL`, `OVERFLOW_GITLAB_WEBHOOK_URL` | Any HTTPS address, for example `https://example.com/api/github/webhooks`, until you register a repository: its forge must be able to reach them. |
   | `OVERFLOW_MODERATOR_GITHUB_USER_IDS` | Empty, or your own GitHub account id. |

   Generate `AUTH_SECRET` with `openssl rand -base64 32`; generate `OVERFLOW_TOKEN_ENCRYPTION_KEY` with `node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"`, which prints the exact 43-character unpadded base64url form the service accepts.
3. Use an already-installed PostgreSQL 17 server **or** start the local Compose service:

   ```bash
   docker compose up -d postgres
   docker compose ps
   ```

   That service publishes PostgreSQL on loopback only by default at host port 5432, and its password is a committed, well-known string. `POSTGRES_HOST_BIND` widens that binding, while `POSTGRES_HOST_PORT` overrides the host port; the container port stays 5432. Compose reads both values from your shell or the root `.env`, so any non-loopback bind publishes a database with known credentials to everything that can route to this machine. To reach it from another host, forward the loopback port over SSH — `ssh -L 5432:127.0.0.1:5432 <host>` — instead of widening the bind address.

   The other quickstart listener is the application: `pnpm dev` binds to
   `127.0.0.1`, so it is reachable only on this machine by default. To expose
   it deliberately, use `pnpm dev --hostname 0.0.0.0`; that listens on all
   IPv4 interfaces, allowing other hosts that can reach this machine to
   connect. Use a trusted development network and set `OVERFLOW_APP_URL` and the OAuth
   callback URL to the host and port those clients use.

4. Point `OVERFLOW_DATABASE_URL` at that database, then install and migrate:

   ```bash
   pnpm install --frozen-lockfile
   pnpm db:migrate
   ```

   If `POSTGRES_HOST_PORT` is overridden, use that same host port in `OVERFLOW_DATABASE_URL`.

5. Start the application:

   ```bash
   pnpm dev
   ```

   Open `http://127.0.0.1:3000` (port 3000 by default, or the port set by
   `PORT`). To use another port,
   pass Next.js's `--port` flag, for example `pnpm dev --port 3130`.
   Set `OVERFLOW_APP_URL` and the GitHub OAuth callback URL
   (`<OVERFLOW_APP_URL>/api/auth/callback/github`) to use that port too; sign-in and
   origin checks depend on those origins agreeing.

Useful verification commands (the geometry check needs a Chrome/Chromium binary and, when it spawns its own server, `OVERFLOW_DATABASE_URL` and `AUTH_SECRET`, both set in the `.env` configured above):

```bash
pnpm test --run
pnpm lint
pnpm typecheck
pnpm build
node scripts/check-page-geometry.mjs
```

The optional geometry command starts a separate production-mode application
listener on all interfaces at port 3219 by default (`OVERFLOW_LAYOUT_CHECK_PORT`
overrides the port), plus a Chrome DevTools listener on an automatically
allocated port. To reuse the loopback application listener instead of starting
another app server, pass `--base-url http://127.0.0.1:3000` (adjust the port if
needed); Chrome still starts.

`CONTRIBUTING.md` covers the rest of the development surface, including the conventions that reject work silently.

### Removing the local development copy

Stop `pnpm dev` with Ctrl-C in its terminal. If you started PostgreSQL with
Compose, run the following from the same checkout, using the same Compose
project name if you overrode it during setup:

```bash
docker compose down -v
```

This removes the project's containers and network and deletes the declared
`overflow-postgres-data` volume, including its database contents. Docker
prefixes that volume's name with the Compose project name. Omit `-v` if you
want to keep the database for a later restart. If you used an existing
PostgreSQL server instead, Compose does not remove that database; remove only
the database dedicated to this development copy with that server's own tools.

Then remove the local environment file and generated files from the checkout:

```bash
rm -f .env next-env.d.ts tsconfig.tsbuildinfo
rm -rf .next node_modules
```

The source checkout remains; installing dependencies and running the setup
again recreates the development copy.

## Operating an instance: GitHub OAuth and webhooks

This section is operator configuration for a deployment you run yourself; on the running instance it is already done. `https://<public-host>` is a placeholder for your own deployment's origin — replace it with that origin, and do not read it as an address to visit.

Create a GitHub OAuth application and a public HTTPS webhook endpoint. Configure the OAuth app's callback URL as `https://<public-host>/api/auth/callback/github`, and set these values in `.env`:

```dotenv
OVERFLOW_APP_URL=https://<public-host>
OVERFLOW_GITHUB_WEBHOOK_URL=https://<public-host>/api/github/webhooks
OVERFLOW_GITLAB_WEBHOOK_URL=https://<public-host>/api/gitlab/webhooks
```

Both forges must be able to reach their callback URLs over public HTTPS. Registrations using repository webhooks get an independent secret and a callback UUID in the `hook` query parameter. Secrets are encrypted with `OVERFLOW_TOKEN_ENCRYPTION_KEY`; they are never returned by the repository API. A credential authenticates only its registered provider, immutable repository/project ID, and GitLab instance. Receivers reject deliveries larger than 25 MiB with HTTP 413.

For App-based GitHub registration, configure a separate registration App with
`GITHUB_REGISTRATION_APP_ID`, `GITHUB_REGISTRATION_APP_PRIVATE_KEY_PATH` and
`OVERFLOW_GITHUB_REGISTRATION_APP_WEBHOOK_SECRET`. Its public HTTPS receiver is
`POST /api/github/app-webhook`; use the same webhook secret in the App's settings
and the environment. Subscribe to exactly `issues`, `issue_comment`,
`pull_request` and `pull_request_review`, and grant repository permissions
`metadata: read`, `issues: read` and `pull_requests: read`. Install the App on
the repositories it will register. These registrations use the App's webhook
instead of a repository webhook with a `hook` query parameter. The receiver
authenticates the App signature and processes only active App registrations;
authenticated deliveries for other repositories are ignored with HTTP `204`.

Leave the registration App variables unset to keep App-based registration off;
App webhook deliveries then receive HTTP `503` (fail-closed). An unset or empty
App id or key path disables App-based registration; an unset or empty webhook
secret makes the receiver answer `503`. A configured but unreadable, unparseable
or non-RSA key throws at wiring time. See [deployment section 4](deploy/README.md#4-create-the-environment-file)
for the key's service-account access. Every GitHub fold reads the repository
through its sponsor's OAuth token.

## Operating an instance: the production service

The production deployment runs the application as a dedicated unprivileged system account rather than as root, under a systemd unit that keeps the filesystem read-only apart from the one cache directory Next writes at runtime. `deploy/overflow.service` is that unit, and `deploy/README.md` is the procedure that stands it up on a host, deploys a new revision under it, and rolls it back. `tests/deploy/unit-file.test.ts` fails if the unit loses any of that hardening.

### Starting, healthy and degraded states

Read the service state, the loopback probe and the journal together:

```bash
systemctl status overflow.service --no-pager
curl --connect-timeout 5 --max-time 5 -sS -w '\n%{http_code}\n' http://127.0.0.1:3000/api/readiness
journalctl -u overflow.service --since '30 minutes ago' --no-pager
```

Readiness checks the database and migration compatibility only. A `200` does
not prove that GitHub or GitLab is reachable, that webhook credentials can be
decrypted, or that reconciliation is progressing. A `503` response contains
only `{"status":"unavailable"}`; its reason is in the journal. These are
operational states, not separate readiness response values:

| State | Signal | Journal message (static text to search for) | Next step |
| --- | --- | --- | --- |
| Starting | Immediately after start or restart, systemd may already say `active` while the listener still refuses connections. | No dedicated application startup-success message. `Reconciliation sweep` shows the startup sweep ran (after that, one line for each sweep that queued, measured or failed something and at least one an hour, in which `idleSweeps` counts the sweeps since the line before that found nothing to do); `Could not finalize abandoned reconciliation runs on startup` reports a failed recovery step. | Use the bounded retries in [deployment verification](deploy/README.md#7-verify). If startup never reaches readiness, inspect the journal and database rather than treating `active` as ready. |
| Healthy | Readiness `200`, successful webhook deliveries, and completed folds when work is due. | `Reconciliation sweep` with `"failed":0`; `Reconciliation drain` with `RECONCILED` when work completes or `IDLE` when no job is claimable. After a queue outage, `recovered:` names the recovered failure site. | Check recent work and the queue below. A successful sweep only enqueues work, and a recovered drain does not prove every repository folded successfully. |
| Degraded | Readiness can remain `200` while repositories fall behind, jobs retry or wait for budget, or webhook credential lookup answers `503`. | `Reconciliation failed for repository`; `Reconciliation drain` with `RETRY_SCHEDULED`, `FAILED`, `BUDGET_HELD` or `LEASE_LOST` (a fold whose outcome went unrecorded because its lease was reclaimed, typically one outliving the ten-minute renewal cap; the job stays queued and folds the repository once more); `Reconciliation GraphQL budget state changed`; `Webhook credential lookup failed (phase credential lookup, selector ` | Match the repository/selector and failure class to the queue and forge delivery history. For upstream failures, check forge availability and sponsor access. For `BELOW_RESERVE`, inspect the moderator budget panel and reset time. For credential lookup failure, check the encryption-key configuration using [section 11](deploy/README.md#11-rotating-the-credential-encryption-key); do not overwrite stored credentials to bypass it. |
| Disconnected | Loopback readiness `503` for a database/schema failure, or no loopback response if the service is down. If loopback works but the public origin fails, inspect the proxy path. | `Readiness probe failed:` carries the database reason; `Reconciliation worker could not drain the job queue` reports a drain outage. `still failing:` counts continued failures. `The database accepts connections but does not answer` marks a hanging database and `The database answers again.` its end. A request stopped before the application may leave no application journal line. | Check PostgreSQL/service state and the reported migration mismatch. Compare the public and loopback paths, then check nginx and the [reverse-proxy requirements](deploy/README.md#reverse-proxy-requirements). Use the deployment or rollback procedure for a release/schema mismatch. |
| Irrecoverable by automatic restart | The service is `failed` after exhausting the unit's five starts in 300 seconds; automatic restarts have stopped. This does not by itself mean data is lost. | Inspect the application error preceding the stop; a configured invalid App key can report `does not contain a parseable private key.` or `does not contain an RSA private key (received `. There is no single application message for every terminal startup failure. | Correct the cause or follow [rollback](deploy/README.md#9-rolling-back). Then reset the start limit with `systemctl reset-failed overflow.service` and start the service. If database recovery is required, follow [backup/restore](deploy/backup-restore.md). |

`Reconciliation drain` emits nonroutine outcomes immediately; routine `IDLE`
and `DEFERRED` counts are aggregated until a drain at or after the 15-minute
interval. A queue-drain outage prints its first failure, then counted summaries
on continued failures at least 60 seconds apart, and `recovered:` on the first
successful drain. Silence inside either interval is not proof of health. If automatic reconciliation is
disabled with `OVERFLOW_DISABLE_RECONCILIATION_SWEEP`, neither the worker nor
the sweep starts; queued jobs remain outstanding.

### Inspect failed or retrying reconciliation jobs

Run this read-only query with a database connection configured for the instance
you intend to inspect:

```bash
psql "$OVERFLOW_DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
select r.owner_name, r.active, j.repository_id, j.state, j.reason,
       j.attempt_count, j.run_after, j.last_failure_at
from repository_reconciliation_jobs j
join registered_repositories r on r.id = j.repository_id
where j.state = 'FAILED'
   or (j.state = 'PENDING' and j.last_failure_at is not null)
order by j.run_after, j.repository_id;
SQL
```

The queue has `PENDING`, `RUNNING` and `FAILED` states, not a `RETRYING` state.
The query includes failed jobs and pending jobs with a recorded failure; the
latter may be waiting for retry backoff or a later deferral. `run_after` is the
earliest scheduled claim time, not a completion deadline. The cause is in the
journal, not an error-text column. Ordinary fold failures get retries after
one, five, fifteen and sixty minutes, then remain `FAILED` on the fifth failed
attempt. The startup and recurring sweep revives the failed job of every
active repository when its slot comes round: as a full sweep pass for a
sponsor under the diff-only backlog threshold; for a sponsor over it the job
keeps its own reason, so a failed webhook job comes back as an incremental
fold and a failed catch-up or re-derivation as its full pass. Two events revive
it sooner: 30 seconds after a start, every repository Overflow can reach, and a
sponsor's sign-in that replaces a refused GitHub authorization. The explicit
reconciliation command in [Reconciliation](#reconciliation) re-reads a
repository's upstream history without reviving its job. An empty result does
not prove health: this query omits new pending work and running jobs.

### Data retention

Webhook delivery receipts and reconciliation run history are pruned automatically, so neither grows without bound. Three windows cover webhook receipts: a PROCESSED receipt is deleted 30 days after it was processed, a FAILED one 90 days after, and an abandoned PENDING receipt — one whose delivery was never finalized and whose processing lease has expired — 90 days after it was received. Reconciliation run history keeps terminal runs (COMPLETED or FAILED) for 90 days after completion, together with their `reconciliation_changes` rows, which go first because the foreign key to the run has no cascade.

Never pruned: a PENDING run at any age (it can still be claimed and completed), and a PENDING receipt whose processing lease has not expired — a live lease means a redelivery can still resume it. A change row is deleted only through its run's expiry, never by its own age.

The pruning is safe for its consumers: receipt deduplication reads only PROCESSED receipts, and a pruned receipt's late redelivery simply reprocesses, because reconciliation is idempotent from the forge's source of truth; runs are read only while PENDING and for account export, whose mapping tolerates a shortened history; and nothing in the application reads `reconciliation_changes`.

The same prune deletes contributor work mail's short-lived rows: a `contributor_work_mail_subscriptions` row whose address was never confirmed once its 24-hour confirmation link has expired, `contributor_work_mail_confirmations` rows older than the 24-hour confirmation-cap window, and `contributor_work_mail_daily` counters older than the two UTC days before today. A confirmed address is never pruned; only opt-out, account deletion or a forge-person removal deletes it.

The prune runs on the reconciliation sweep tick — once at startup and then every six hours — and reports what it deleted on one info line per tick. It is disabled together with the sweep by setting `OVERFLOW_DISABLE_RECONCILIATION_SWEEP` to any non-empty value.

## Failure alerts and off-host copies

The off-host copy of the backups is the software's job, and the alerts remain the maintainer's. `overflow-offhost-backup.timer` runs a nightly job that dumps a reduced set of the database, compresses it, encrypts it with `age` to a public key, and posts the encrypted file to a private Discord channel, where both the posted message and the host's local copy are kept for 14 days — [deploy/backup-restore.md section (i)](deploy/backup-restore.md#i-the-encrypted-off-host-copy) documents the copy and stands up the units. The on-host dump in `/var/backups/overflow` sits on the same disk as the database it protects, so the off-host copy is what survives a lost disk; the data that cannot be rebuilt from GitHub — accounts, encrypted credentials, moderation history, audits, corrections, API tokens and credit adjustments — is what the copy carries off it. What remains the maintainer's responsibility is owning the alert delivery below, and the age key custody: the private half of the key is kept in a place that does not depend on the host — never on the host, never in the backups channel — and without it the off-host copies are unreadable.

When `overflow.service` or `overflow-backup.service` fails, systemd's `OnFailure=` starts `overflow-alert@<failed unit>.service`, which mails the failed unit's journal tail to the address in `/etc/overflow/alert-recipient` — host configuration, root-only, never committed — through the host's exim4 smarthost. The route works by design only while the host's mail route works; that dependence is a property of the design, not a defect of it, and the alert unit's own journal shows a submission that could not go out. Alerts are throttled to one message per failed unit per 30 minutes: the first failure mails immediately, sustained failures re-mail every 30 minutes, bounded far below the mail account's daily limit, and suppressed repeats land in the alert unit's journal. The failure after which systemd gives up restarting the unit is always mailed. A bounce watcher —
`overflow-bounce.timer`, running `overflow-bounce.service` every 15 minutes —
covers what the mail route cannot see about itself: it tails the local spool
the aliased bounce addresses file into and reports two classes of message, a
delivery-failure notification for an overflow address (a remote failure on the
alert route) and a non-DSN alert or canary message that landed in the local
spool instead of delivering off-host. Its acceptance leg, the
`overflow-canary: root` and `overflow-alert: root` entries in `/etc/aliases`,
is host configuration, documented with the install, verification and rollback
in [deploy/README.md section 12](deploy/README.md#12-failure-alerts).

On an alert: read the failed unit's journal with `journalctl -b -u <unit>`, then follow [deploy/backup-restore.md](deploy/backup-restore.md) for a failed backup and [deploy/README.md section 10](deploy/README.md#10-deploying-a-new-revision) for a failed service. When the failed unit is `overflow.service`, a start within five minutes of the crash loop's give-up is refused with `Start request repeated too quickly` until `systemctl reset-failed overflow.service` runs or the 300-second window elapses.

That route is also the only one alerts take, which leaves its own failures silent: a mail path that has stopped delivering is indistinguishable from a host that has had nothing to report. When enabled, `overflow-canary.timer` runs `overflow-canary.service` daily at 03:20 UTC to close that gap. **On the documented deployment the timer is disabled**: the daily mail was noise, and the maintainer accepted the consequence. The scheduled check does not run, so the canary does not check for silent mail-path failures automatically. With the installed units and host files configured, run a check by hand with `sudo systemctl start overflow-canary.service`, then read `journalctl -u overflow-canary.service --no-pager -n 20`; resume the daily check with `sudo systemctl enable --now overflow-canary.timer` and verify with `systemctl is-enabled overflow-canary.timer` and `systemctl list-timers overflow-canary.timer --no-pager`.

When run, the canary mails a probe by the same route, then reads the verdict from the exim mainlog: a stopped daemon, revoked credentials, greylisting or any 5xx leaves a `defer` or `rejected` line against the message's id and never a `Completed`, and those are caught. A path that cannot deliver is reported to a Discord webhook rather than by mail, because a mail failure reported by mail is a report nobody receives; the canary also exits nonzero, so the failure is visible in `journalctl -u overflow-canary.service` either way. One report is posted per dead streak, and the first successful run clears it. **What it does not catch is a recipient address that is wrong, deleted or converted**: a `Completed` line means the smarthost accepted the message, and nothing observable from the host distinguishes that from the mailbox existing. After re-enabling the timer, treat a run of missing canary mail as a finding in its own right, at the same weight as a failed backup. [deploy/README.md section 12](deploy/README.md#12-failure-alerts) carries the install, what the verdict does and does not cover, and the two-sided verification.

## Contributor work mail

Members can opt in to one email a day at most, sent only when issues their own issues board lists as open to claim have newly appeared; the account-data notice's "Work notification mail" section is what they are told. The feature is off until all three `OVERFLOW_CONTRIBUTOR_MAIL_*` variables in the [environment reference](#environment-reference) are set and valid. With all three unset the service behaves as if the feature did not exist: no digest interval, no transport, no dashboard panel for a member with no stored address, and the opt-in `POST` routes answer `404`. A partial or invalid set is off too, and startup logs one warning per bad variable, naming the variable and never its value.

Before enabling it:

- **Use a dedicated sending identity and transport.** Contributor mail never goes from the operator's alert mailbox (`/etc/overflow/alert-recipient`) and never through the host's exim smarthost or the `smtp.gmail.com` consumer account the failure alerts use. Configuration refuses a loopback or `localhost` host and `smtp.gmail.com` / `smtp.googlemail.com`; a separate From identity is the operator's part.
- **Transport is SMTPS with implicit TLS**: `smtps://<user>:<password>@<host>[:<port>]`, port 465 by default, with the server certificate verified. Plain `smtp:` and STARTTLS are refused. The URL carries the password: keep it in `/etc/overflow/overflow.env` only.
- **DKIM-sign the mail with `List-Unsubscribe` and `List-Unsubscribe-Post` in `h=`.** Every digest carries both headers for one-click unsubscribe, and [RFC 8058 section 4](https://www.rfc-editor.org/rfc/rfc8058#section-4) requires a valid DKIM signature covering them; without it a receiver should not offer the one-click button. Overflow does not sign: configure the provider to sign for the From domain, with SPF and DMARC aligned.
- **Set `OVERFLOW_CONTRIBUTOR_MAIL_DAILY_LIMIT` below the provider's daily sending limit.** It counts every contributor mail that may have left — confirmations and digests — per UTC day; once spent, confirmation requests are refused and digests stop until the next UTC day.

Then restart `overflow.service` and check the journal for a warning naming a variable. The account-data notice renders the From address and the transport host from this configuration, never the username, password or URL.

The digest runs hourly, mails each confirmed address at most once per 24 hours and does not retry a failed send, whose issues count in the next day's digest instead; it logs fixed lines and SMTP reply codes, never an address, token or reply text. It starts with the reconciliation background, so `OVERFLOW_DISABLE_RECONCILIATION_SWEEP` stops it too — and with it the startup warnings and the retention prune that deletes unconfirmed addresses — while the opt-in routes stay live: members can still add and confirm an address, and confirmation mails still go out, but no digest is sent until the variable is cleared and the service restarted.

The one-click unsubscribe URL carries its token in the query string (`/api/work-mail/unsubscribe?token=…`): the mail client's one-click `POST` and the unsubscribe page's button both request that URL, so nginx's access log records the token, for the log's normal retention. The token's only power is deleting the one address it was mailed to; it signs no session and reads nothing. A token signed under the previous `OVERFLOW_TOKEN_ENCRYPTION_KEY` still verifies during a key rotation.

## Reconciliation

A repository is folded from a durable queue rather than inside the request that noticed it had fallen behind. A GitHub webhook delivery records a reconciliation job for the repository and answers immediately; when admission is available, an in-process worker normally claims that job within seconds, folds the repository, and clears the job. After claiming, a GraphQL budget hold can defer that repository to its sponsor's reset time, releasing the lease so the worker can continue to other repositories. A fold that throws is retried on the job after a minute, five, fifteen and an hour, and a repository that exhausts those retries stays visibly failed rather than disappearing from the queue. Registering a repository records the same kind of job, because the work already in the repository predates the webhook.

A sweep runs at startup and then offers a slot to every active repository, pacing each sponsor's repositories across its own sweep window, six hours unless `OVERFLOW_RECONCILIATION_SWEEP_WINDOW_MINUTES` sets another length, with slots at least 15 seconds apart, so a sponsor with more active repositories than the window holds 15-second slots reaches each repository once per that many slots instead. A delivery that failed on our side is not left to the sweep, because GitHub sends no failed delivery again by itself: the process remembers its repository and queues an incremental fold within 30 seconds of the database taking it again, and 30 seconds after every start it queues one for every active repository it can reach, for the deliveries that a restart lost. A repository owns one job row, so a repository already queued keeps its place and its backoff, and one whose retries were exhausted is revived. Under the diff-only backlog threshold a slot queues a full sweep pass, so missed webhook deliveries and repositories left failed by a GitHub outage are offered for repair within one sweep window without manual intervention; completion can take longer because of budget holds, queued work, or further GitHub failures.

A registration's import is a full pass of its own: it starts with the registration, waits for no sweep slot and keeps its progress across holds. A sponsor whose stored backlog — the sum of stored issue and pull-request counts over its active repositories, each repository's stored count refreshed at most once per six hours — strictly exceeds `OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG` (default 1000) is diff-only: its repositories fold incrementally, from their webhook events and from their sweep slots, each of which queues an incremental (`WEBHOOK`) fold instead of a full pass, never turns a queued job into a full pass and is not limited by the sweep request budget. There, a missed delivery is repaired for the issues it left stale when a later fold reads them — a fold that runs reads the issues updated since the last successful checkpoint — or by a manual reconciliation; an issue deleted or transferred away is dropped by the next fold that runs: it lists the open issues, at most once per six hours and whenever the cache holds one, reads each cached open issue the list lacks, and removes the ones the forge no longer returns; a FAILED job is revived by the repository's next slot or webhook delivery; a fold-revision bump is re-derived by the repository's next fold of any kind, from the stored evidence; and an evidence-format bump is re-derived only by a full pass, because the other folds skip a repository whose evidence has another format. After either bump the catch-up queues a full pass of each repository that is behind — one repository per sponsor per sweep tick, smallest stored size first — and takes a repository off the queue again once its evidence and its derived rows are current; the first pass of a newly listed repository always runs. A change of the fold that needs something the stored evidence lacks therefore bumps the evidence format.

A closing pull request linked to an already closed issue moves neither item's update time and sends no webhook delivery, so on a diff-only repository only a re-read finds it. Once six hours have passed since the last full pass or open listing, the next fold that runs, besides the open listing, re-reads up to 50 of the repository's issues that hold a no-closing-pull-request closure, those with the ids after the last one it re-read first and then from the lowest, and a closing pull request linked since then replaces the closure with the settlement or unwritable kind the fold derives from it. A closure is therefore re-read within ceil(C / 50) re-reading folds, C being the number of distinct no-closing-pull-request closures the repository holds over that time, so it grows by one re-reading fold per 50 closures. Re-reading folds are at least six hours apart and, with the slot's fold, at most six hours plus P apart, where P is the sweep window, or 15 seconds times the sponsor's active repositories when that is longer: the bound is ceil(C / 50) × (6 h + P), 12 hours per 50 closures at the default window, and longer when a budget hold, a cooldown or queued work delays a fold. On GitHub, a re-read issue costs one issue query and at least one timeline page, plus a page per further 100 timeline items and per 100 labels or closing references past the first 20 — two requests for a typical issue, so at most about 100 per re-check — plus at least a reviews page, a dismissals page and a diff for each closed or merged pull request a re-read issue references, which an issue still unlinked has none of. With each slot fold's repository verify and one listing page (when no more than 100 issues changed since the last checkpoint: a repository whose deliveries stopped also pays a page per 100 changed issues, plus the further pages and pull-request evidence those issues need), and the open-issue listing of about one request per 100 open issues and pull requests (O), a diff-only sponsor with R active repositories of typical issues sends at most about R × (ceil(W / 6 h) × (100 + ceil(O / 100)) + 2) such requests per sweep window W, R × (102 + ceil(O / 100)) at the default window, outside the sweep request budget; a transient failure can repeat a read up to twice. The slot folds every repository once a window whether or not it holds such a closure. An under-threshold repository's incremental folds run the same re-check, at the same cost and also outside the sweep request budget, whenever six hours pass since its last full pass or re-check, as when its sweep pass is held or the window is longer than six hours. A closing reference that changes on any other closed issue without moving its update time or producing a delivery is read only by a full pass. An omitted oversized fact has no automatic repair either: while the most recent stored pass omitted an oversized fact (a payload past the 64 MiB per-fact limit), every fold of an over-threshold repository that is not a full pass (a slot, webhook or override fold) skips without folding until a full pass rewrites the evidence complete, and the catch-up re-queue does not re-queue for omitted facts — unsafe there means missing, written by a different evidence format, or derived under an older fold revision — so a stalled repository needs a manual reconciliation (`pnpm reconcile --repository <owner>/<name>`), whose full pass re-observes every fact: if each fact now fits the limit the evidence is rewritten complete and incremental folds resume, while a fact still past the limit is omitted again and the skipping continues until it does not.

When a repository's stored count cannot be refreshed — the count read fails or returns nothing — the sweep looks the repository up by its numeric ID with its sponsor's credential. Only a 404 there marks it gone: one warning line names the repository ID and says the forge no longer returns it, the `Reconciliation sweep` line counts it under `gone` instead of `measureFailed`, and its count read is skipped for six hours and then tried again; a read that succeeds forgets it. The repository keeps its sweep slot, a fold that reaches it records it unavailable, and its registration is not changed. A repository the sponsor's token can no longer see also answers 404. Any other outcome — the repository still returned under another name, a lookup that fails, no token — reports the failed count read at error priority as before. The memory is per process, so after a restart a gone repository is warned about once more.

`OVERFLOW_GITHUB_GRAPHQL_BUDGET_RESERVE` controls reconciliation's admission threshold (the bare `GITHUB_GRAPHQL_BUDGET_RESERVE` stays a fallback, read only when the prefixed name is unset). It defaults to 500 points; `0` disables the budget hold. Set a nonnegative integer: missing, blank or malformed values fall back to 500. A very large valid value deliberately makes the threshold restrictive, potentially holding every pass with a known current reading. Under the repository lock, after resolving its sponsor and before starting a run, the fold holds when that sponsor's recorded remaining balance is below this threshold. GitHub serves an account from two buckets of points with an hourly window each, and a request draws either: a fold holds only while every bucket seen in its current window is below the threshold, and a bucket whose window is over admits it. A held job is deferred to the earliest of their reset times without consuming retries; its outcome is `BUDGET_HELD`, distinct from a cooldown's `DEFERRED`. This admission check also applies to direct folds. An absent or expired reading, or an unavailable observer, permits admission until a usable reading is available.

This is an **admission threshold, not a guaranteed remaining balance**. An admitted pass may fetch many pull requests and paginate without a point ceiling, so it can spend past the reserve. The threshold stops new passes; it does not cancel requests within an admitted pass. A request that an empty bucket refuses is sent again up to three times over seven seconds, since the next one may draw the other bucket; the fold goes to its cooldown when both are empty or no try finds points.

The sweep request budget bounds the GitHub requests a sweep fold may send. It is kept per sponsor and reset with the sponsor's sweep window, defaulting to 3000 requests per sponsor, read from `OVERFLOW_RECONCILIATION_SWEEP_REQUEST_BUDGET`, with the bare `RECONCILIATION_SWEEP_REQUEST_BUDGET` read when the prefixed name is unset; a value above 2147483647 (the largest the store's integer column holds) is rejected and the default applies. Only a fold that runs under the budget spends it or can be held by it: an under-threshold sponsor's sweep rotation slot's fold, a catch-up pass, or a diff-only repository's re-derivation. Webhook, registration and override folds, a diff-only sponsor's slot folds, a re-derivation of an under-threshold repository, and the explicit command's folds run outside it and are never held. A repository owns one job row, so a webhook delivery, slot or override that meets a pass held by this budget makes the row due at once as its own incremental fold, and so does a hold that finds deliveries waiting; `sweep_held_until` keeps the pass owed, and once that time has come the row's next run is the pass, which goes on with what it had read. Each repository's requests in a window start from its share: the budget divided by the sponsor's active repositories, rounded down. A request is admitted only while the sponsor is under its budget, and an admission charges both the sponsor and the repository. A repository under its share is admitted on that alone. A repository past its share borrows: it is admitted only while no other active repository with a due budget-bound job (a sweep or re-derivation job that has not failed and whose run time has come) is still under its own share. An idle repository's share is therefore lent to siblings that need it once every due repository has spent its own, and a repository past its share is held with budget left when it asks while a due repository has not yet spent its share; that hold lasts until the window resets, even when the sibling reaches its share later in the window. The oldest jobs therefore cannot take a whole window from a sibling: a repository whose budget-bound job is due whenever a sibling asks to borrow keeps its whole share for the window, whatever the size or job age of the other repositories, and its run that needs no more requests than its unspent share is not held by this budget while the sponsor's set of active repositories stays the same. Only a repository that had no due job while a sibling borrowed can lose: its job becomes due after its idle share was lent, and it can find the sponsor's budget spent until the window resets. A repository that activates mid-window lowers every share at once; the sponsor's budget still caps the window. A re-derivation job counts as budget-bound even for a sponsor under the diff-only threshold, whose re-derivations run outside the budget and spend nothing: while such a job is due, no sibling borrows. When the sponsor's budget is spent, or the repository is past its share while a due sibling is still under its own, the fold's next GitHub request holds the run for the rest of the sponsor's window: the job is deferred to the window reset with the same `BUDGET_HELD` outcome the GraphQL admission hold records, and the durable walk resume point below lets a held sweep pass continue. Every run spends its first requests before it can stage anything — the repository verify and a listing page — so a share no larger than that overhead admits requests that make no walk progress: size the budget well above the number of active repositories times that overhead. Completing a pass needs more than walking: after its walk, the pass lists the whole repository again to find subjects that disappeared, about one request per 100 listed issues and pull requests plus boundary pages, and a held run keeps what that listing has seen and the verdict of each lookup that follows it (a subject the listing omitted is looked up: deleted from the pass if gone, otherwise recorded as listed; a subject's read is its whole read — for a pull request the lookup, closing references, reviews and diff together — and is redone if a hold stops it part-way), so the next run resumes from the last subject listed instead of its first page. Every later run first spends its verify and one resumed page of each listing, so a repository that each window admits those plus one more listing page or subject read completes its pass whatever its size, over as many windows as the listing and reads need. A subject deleted after the listing passed it stays in that pass's result and is dropped by the next pass. That progress is kept as the pass's absence-listing records, at most one per run that reaches the listing, bounded by the record ceiling below. Once the ceiling stops new records, every later run resumes from the last record kept, so such a pass completes only while what lies past that record fits one window. A budget below the number of active repositories rounds every share to zero and admits no budget-bound request at all. The size measure above is not a fold: its count read neither spends nor is held by this budget.

The sweep window is six hours by default. `OVERFLOW_RECONCILIATION_SWEEP_WINDOW_MINUTES` sets its length in whole minutes — `90`, for example, resets each sponsor's budget every 90 minutes, holds a spent sponsor until that reset, and spaces the sponsor's repositories across 90 minutes — and the account-data notice states the configured length. Missing, blank, malformed, nonpositive or unsafe-integer values fall back to six hours. The service reads it from its environment, which systemd loads when the service starts, so a change takes effect on restart; a job already held at the restart keeps the reset time it was held until.

A held sweep pass keeps at most 1000 absence-listing records by default, configurable with `OVERFLOW_RECONCILIATION_SWEEP_PAGE_CEILING`. A run that finds the ceiling reached stores no record, and a pass reopened holding more records than the ceiling (as after the ceiling is lowered) drops them all, so the next run lists those subjects again. The folds published while a pass is held do not discard it: each resumed run lists what was updated since and reads those subjects again. A budget-bound full walk resumes from its durable resume point per listing stream, keyed by last-update time plus an identity tiebreak, and stages each subject's evidence as it advances. That staged evidence, not the records, carries the walk across holds: held runs retain it and publish only after the walk completes. A kept pass is replaced by a fresh one that reads its subjects from the forge again after five consecutive failed runs (a run stopped by a budget or the forge rate limit is a hold and resets the count) or once it is fourteen days old, so a pass that needs more than fourteen days of windows is replaced every fourteen days and never completes.

For every GitLab version, each issue and merge-request listing stream starts at page 1 with `updated_after`, carrying the server's timestamp anchors verbatim within the window. The walk visits the whole sorted raw page, including the terminal timestamp group, with staging-aware deduplication at its resume point. On a full page it then drains that single-timestamp slice with `updated_after` and `updated_before` at the boundary, using offset pages, before continuing with offsets past the inclusive slice until newer rows appear. This offset shortcut stays local to the current window; `CollectionWalkBound` caps the accumulated slice and continuation at 150,000 rows or 2,000 pages per boundary, counting rereads, and exceeding either limit rejects the walk. A held run reopens from its durable timestamp and identity tiebreak and deduplicates the repeated boundary subjects against staging.

The `reconciliation_sweep_walk_subjects` staging table scales with the evidence facts (about 30 MiB per 1700-subject corpus). Its rows exist only while a pass is open and cascade away with the pass; its data is excluded from the reduced off-host backup.

The GraphQL budget panel at the end of the moderator page (`/moderation`) displays one entry per known quota owner: the account's GitHub login when already available from the moderator roster, otherwise its account ID, followed by the recorded remaining balance, optional limit, reserve, reset time, observation time and hold state. Every GitHub fold reads through its repository's sponsor's OAuth token, so every fold spends that sponsor's GraphQL and REST quota; the admission hold above governs the GraphQL spend only. Each sponsor account's readings and transitions are keyed by account ID, never by a credential. Unowned gateways record nothing. Within the newest window of each of the owner's buckets, told apart by their reset times, the store retains the lowest balance and rejects older windows, so delayed responses cannot erase a known hold. The panel shows the reading that decides: the fullest bucket, or when none reaches the reserve, one whose window is over, else the one that resets first. Observations are process-local and disappear on restart; they are not shared across application instances. No owners observed yet is displayed separately from a known owner's unobserved or held budget.

For the production systemd deployment, edit `OVERFLOW_GITHUB_GRAPHQL_BUDGET_RESERVE` in `/etc/overflow/overflow.env`, then run `sudo systemctl restart overflow.service` to apply the new environment. In local development, update `.env` and restart `pnpm dev`. Restarting also clears the process-local observation, so the panel initially reports an unobserved budget.

Setting `OVERFLOW_DISABLE_RECONCILIATION_SWEEP` to any non-empty value turns off the worker as well as the sweep, which is the whole of automatic reconciliation: jobs still accumulate, and nothing drains them.

Run reconciliation explicitly when GitHub history must be re-read:

```bash
# Reconcile one explicit registered repository by owner/name.
pnpm reconcile --repository <owner>/<name>

# Reconcile every active registered repository.
pnpm reconcile
```

Reconciliation materializes issues, linked pull requests, settlement proof, self-work calibration, and unclaimed contributor records. PostgreSQL serializes each repository from snapshot collection through materialization. Eligibility is reconstructed at merge time from immutable moderation history, so a later sanction cannot rewrite eligible historical facts.

An issue closed by several merges, as after a reopening, is settled for the first of them that has a price. Where none has one, the latest merge of another member's work holds the outcome, and a correction granted before that merge does not apply to it. A settlement that has a price stands once its evidence window has closed, fifteen minutes after the merge. Reopening or deleting the issue, unlinking its pull request, or editing or deleting the sponsor's comment or a `/donate` comment after that changes nothing in it, and a deleted issue keeps its row for as long as its settlement exists. GitHub does not date most of these changes, so one that reconciliation first sees after the window closed counts as made after it. Only a moderator changes such a settlement, by granting a correction. Label history is dated: a label withdrawn inside the window still leaves the work unsettled, however late it is read.

A rollback to a release older than donated settlements keeps migrations 086 and 087, because a rollback never undoes migrations. That release's writer folds donated work as paid, and `settlements_materialized_status_check` refuses its update of a `DONATED` row, so each reconciliation of a repository holding one fails, and is retried like any failing fold, rather than paying the donor; the repository folds again once the newer release returns. The same release's settlement history and proof reads fail for an account party to a donated settlement. That release's closed-PR dispute grant also stores a reversal line without checking the landing's status, so granting a dispute against a donated landing writes a line debiting the donor for credits they were never paid. Migration 090, also kept, makes the ledger and credit-limit views ignore stored reversal lines and derive each grant's reversal from the landing settlement's live status, so that line moves no balance; but every release older than migration 090 replays stored dispute lines in its own board query's sponsor credit limits and does not see derived reversals there. Migration 091, also kept, drops the foreign keys from stored dispute and moderation adjustment lines to their settlements, so that release's fold can delete a settlement such a line names; the credit-limit view keeps counting a moderation line whose settlement is gone, but every release older than migration 091 inner-joins moderation lines to their settlements in its own board query's sponsor credit limits and drops that line there. While rolled back past this release, hold every closed-PR dispute grant.

### Upgrade existing webhook subscriptions

New registrations subscribe to `issues`, `pull_request`, `pull_request_review`,
and `issue_comment`. Comment creation, editing and deletion each invalidate the
payload's issue subject and queue repository reconciliation through the same path
as issue events, regardless of the comment text, author or issue state.
Comment events leave the fold's pricing, author/edit evidence rules and fifteen-minute grace as they are.

Deploy and verify the comment-capable release before upgrading existing hooks.
With the deployment's `OVERFLOW_DATABASE_URL`, `OVERFLOW_TOKEN_ENCRYPTION_KEY`,
`OVERFLOW_GITHUB_WEBHOOK_URL`, and `OVERFLOW_GITLAB_WEBHOOK_URL` loaded, run:

```bash
pnpm webhooks:upgrade
```

This enumerates active registrations, decrypts each sponsor's OAuth token, and
resolves the current public repository by its immutable GitHub ID. It updates
the persisted hook ID at that repository's current owner/name. GitHub's
[additive webhook update](https://docs.github.com/en/rest/repos/webhooks#update-a-repository-webhook)
retains unrelated subscriptions and active state. The command stages an encrypted,
independent credential, then configures its callback UUID and secret together,
even when event subscriptions are already complete. It verifies the returned hook
ID, callback URL, and events before marking the credential configured. Retries
reuse pending or configured material, including after a remote timeout or queue
failure. Avoid concurrent manual hook edits.

Migration 043 must run before the scoped receivers start. Legacy hooks are rejected
until upgraded; there is no shared-secret fallback. Run the upgrade promptly and
complete the queued full reconciliation to recover gaps. Retire the previous
shared credential after all registrations migrate; keep `OVERFLOW_TOKEN_ENCRYPTION_KEY`,
and change it only by the [key rotation procedure](deploy/README.md#11-rotating-the-credential-encryption-key).

Each JSON outcome identifies the registration by its local ID, reports
`subscription` separately from `queue`, and names a sanitized failure stage.
`VERIFIED` means the subscription was confirmed; `QUEUED` means a full upstream
refresh was durably requested through the existing rederivation mechanism, not
that the fold has finished. Historical missed comments have no known subject to
invalidate, so this administrative repair bypasses incremental checkpoints.
A hook that was disabled stays disabled. Every verified run requests full repair,
including reruns after a queue failure.
The summary counts `succeeded`, `failed`, and `gone` registrations. A GitHub or
GitLab by-ID lookup that returns 404 with the sponsor's token reports
`subscription: "SKIPPED"`, `queue: "NOT_ATTEMPTED"`, and `failure: "REPOSITORY_GONE"`.
It counts only as `gone`, leaves the registration unchanged, and does not fail
the run. This includes a repository the sponsor's token cannot see, such as one
made private without that token's access. Exit 0 requires `failed` to be zero;
exit 1 indicates a failed step; exit 2 indicates invalid arguments. Lookup
errors, missing tokens, missing/inaccessible hooks, lost admin rights, returned
private repositories and mismatched IDs remain failures. Restore the sponsor's
access or correct the reported registration problem, then rerun. `UPGRADE_FAILED`
indicates configuration or enumeration failed before a complete summary was available.
Rerun `pnpm webhooks:upgrade` for any `REPOSITORY_GONE` line you doubt: a transient
404 can still leave a `REVISION` record, so redeploying that SHA skips the upgrade.

Retain the JSON output and real exit status with the deployment record, as the
[ordinary deployment procedure](deploy/README.md#10-deploying-a-new-revision)
does. The startup sweep reconciles evidence but does not upgrade subscriptions.

## Account deletion and export

A person may ask for everything the service stores about them, or for their
account to be deleted. Deletion is pseudonymisation: the account row survives
with its identifier, so ledger history stays attributable, but nothing that
lets anyone act as the person survives with it.

### Requests

Members signed in to Overflow delete their account and download its export
themselves, from the "Your account data" section of their dashboard; no
request to the operator is needed. The tracker route below stays for people
who cannot sign in to Overflow; the commands below refuse a deletion or removal
on the same grounds as the dashboard, and "Sponsors and moderators" below gives
the operator's route through those grounds.
Their requests arrive as an issue on the public tracker (the
Code of Conduct's [Reporting](CODE_OF_CONDUCT.md#reporting) section); there
is no private channel. Act only for the account that opened the issue, and
resolve that account's numeric id before touching anything with
`gh api repos/Nitjsefnie/Overflow/issues/<number> --jq .user.id`. Pass that
id to the commands below — never a login.

Post the export in the requester's issue only when BOTH hold: the requester
has confirmed in that issue that they accept a public reply, and every export
section that records the account acting on other accounts is empty —
`moderationEvents.asActor`, `calibrationAudits.asReporter`,
`calibrationAudits.asModerator`, `moderatorRoleChanges.asActor`, and
`settlementOverrideRequests.asDecider` — and `calibrationAudits.asAccount`,
the audit reports filed about the account, is empty too: those rows identify
the reporter. The acting-on-others rows carry the rationale, decision and
reason text written about other people, which the requester's consent cannot
cover. The confirmation matters on its own too: the export
also includes the account's own enforcement state and the reasons recorded on
moderation events targeting it. If either condition fails, do not post the
export. The requester can sign in with the same GitHub account and download it
from the "Your account data" section of their dashboard; otherwise the export
is held.

### A person who never signed in

A request from a person who never signed in has no account row to delete and no
dashboard route, so the operator handles it by hand with the forge-keyed
commands — keyed by forge provider, normalized HTTPS instance origin and numeric
forge id, never a login alone. GitHub defaults to `https://github.com`; GitLab
requires `--instance-url <https-origin>` and refuses a request without it.
Resolve the numeric id first (`gh api users/<login> --jq .id` for a GitHub
person), and pass `--login` only to widen matching to rows that carry no
numeric id: an issue's owner login is the one identity column with no id beside
it, so the commands resolve login copies from id-keyed rows themselves and add
the explicit `--login` token to those.

The export writes every row naming the person, one section per store, each with
its table name, its rows and its count: the account row if they have one, all
identities linked to their account, the issues they authored or claimed
(bodies included),
their pull requests, the settlements crediting them, the per-repository cache
facts whose payloads carry their identity, the change-log entries recording
their logins or ids, policy diagnostic rows, the suppression decision itself,
and the moderation notes naming them. It is an access
copy: secret material appears only as presence booleans, never as a value.
Where a table carries no provider column, matching is scoped by the row's
repository's provider and instance origin. A numeric id, where present,
controls matching; a verified login is used only where the id is absent, so
a reused login never overrides a known different id. Issue display copies
first use cached numeric author identities and actors anchored by event or
comment id; a verified login is the fallback when that evidence has no id.

The removal applies one documented decision per store — the decision table is
the module constant `forgePersonRemovalDecisions` in
`src/lib/accounts/forge-person.ts` and is the whole policy in one place:

- `users`, `user_forge_identities` — pseudonymised: a matched account has every
  linked forge identity scrubbed by `user_id`, even on another provider or
  instance; a provider-only person with no matched account has no linked
  credentials to clear. The rows and the numeric ids stay (the ledger attributes
  work by them) while logins are tombstoned to
  `(data subject removal)` and tokens cleared; the account row is stamped
  `deleted_at` and its API token is deleted. The removal is refused while the
  person sponsors a registration that has not been unregistered
  (`SPONSOR_BLOCKED`, naming each repository — `unregister` each matched
  account first, by the `github_user_id` its row in the export carries, as with
  deletion), and then while a live matched account leads a team with another
  current member or a positive balance (`TEAM_LEAD_BLOCKED`, naming each team,
  cleared with `--release-teams` as with deletion).
- `issues`, `pull_requests`, `settlements` — pseudonymised: rows the person
  authored lose their stored body text, and every login and numeric-id copy
  naming them is tombstoned or dropped; the attribution keys the ledger needs
  (`author_id`, `creditor_id`) and everyone else's rows stay untouched. The
  sponsor's done-when statement is cleared on the issues of every repository
  whose registration still names the person as sponsor.
- `repository_reconciliation_evidence_facts` — pseudonymised in place: payload
  identity fields (issue authors, comment authors, history actors and
  assignees, nested closing-PR authors) are tombstoned; titles, reviews,
  diff fingerprints and the diffs of disputed pull requests are kept — proof
  material that names no reviewer.
- `contributor_work_mail_subscriptions`, `contributor_work_mail_confirmations`
  — removed: a matched account's opt-in work-mail address, its pending
  confirmation and its confirmation history are deleted, so no digest reaches
  the address after the removal.
- `team_invitations` — removed: the open team invitations to a matched account
  and from a team it leads.
- `moderation_events` — kept: the moderation audit trail is immutable by
  trigger, so its rows, states and reasons stay exactly as written; the export
  lists the notes naming the person so the request can be answered about them
  by hand.
- `reconciliation_changes` — kept: the append-only journal is not rewritten;
  new structured identity and generated diagnostic references are scrubbed
  before every write, and retention prunes old entries with their run after
  90 days.
- `repository_policy_violations` — kept as written until a later publication
  replaces the current set. The access copy includes matching diagnostics.
  New diagnostic actor logins and generated reason references are scrubbed
  before publication and journaling.
- `data_subject_suppressions` — kept: the namespaced id and every verified alias
  remain to enforce the removal and are included in the access copy.
- `registered_repositories`, `webhook_deliveries`, and the account-keyed
  stores (audits, calibrations, role changes, override and contest requests,
  runs and usage, credit adjustments) — kept: the registration belongs to its
  sponsor (unregistering is the separate objection lever), receipts carry no
  person columns, and the account-keyed stores follow the account-side
  deletion and export when the person has an account.

The removal records a suppression — one row per (provider, normalized instance
origin, numeric forge id) in `data_subject_suppressions`, retaining all verified
login aliases across reruns. Shared account-deletion and data-subject tombstones
are excluded from alias resolution. The aliases come from id-bearing users,
linked identities, PRs, settlements, claim assignees and cache authors, assignees
and history actors. An operator-supplied `--login` must be verified against the
person before use on login-only fields.

Every later reconciliation pass checks only suppressions for its repository's
provider and origin inside the publication transaction, before writing derived
rows, cache facts or generated policy diagnostics. Retained moderation and
journal text, existing diagnostics until replacement, titles and proof
material are outside the scrub. Id-bearing fields match by id; login-only
fields use the verified aliases. Different people with the same id on different GitLab
instances are separate. The removal takes the fold's repository advisory locks
for that provider and origin, so it cannot race a pass in mid-publication. A
repeat removal retains previous aliases and adds newly verified ones. Imports
also learn and retain new aliases from incoming id-bearing evidence before
scrubbing. If a person renames, rerun with their verified `--login` to cover
login-only rows that have no accompanying numeric evidence. Backups taken
before the removal keep the pre-removal
data until each dump is pruned — in practice about 15 days, like any
pre-deletion dump.

### Running the commands

On the deployment host, with the deployment's `OVERFLOW_DATABASE_URL` loaded:

```bash
cd /srv/overflow
. /srv/overflow/scripts/systemd-env-file.sh; export_env_file /etc/overflow/overflow.env
node --import ./scripts/register-path-aliases.ts scripts/account.ts export --github-user-id <github-user-id>
node --import ./scripts/register-path-aliases.ts scripts/account.ts delete --github-user-id <github-user-id>
node --import ./scripts/register-path-aliases.ts scripts/account.ts delete --github-user-id <github-user-id> --confirm
node --import ./scripts/register-path-aliases.ts scripts/account.ts export-forge --provider <provider> --instance-url <forge-origin> --forge-id <forge-id>
node --import ./scripts/register-path-aliases.ts scripts/account.ts remove-forge --provider <provider> --instance-url <forge-origin> --forge-id <forge-id>
node --import ./scripts/register-path-aliases.ts scripts/account.ts remove-forge --provider <provider> --instance-url <forge-origin> --forge-id <forge-id> --confirm
```

Each command writes its JSON document to standard output and reports its
outcome through an exit code. The account export covers every table with a
foreign key to the account — not every record that mentions the person: rows
naming the person only by GitHub login or id, with no foreign key to the
account, are not exported. Encrypted tokens appear only as presence booleans
(`hasStoredGitHubToken`, `hasStoredToken`), while the API-token hash and the
webhook secrets are omitted entirely; API-token metadata is `createdAt` and
`expiresAt`, never the hash. `workMail` carries the opt-in work-mail address
with its request, confirmation-expiry, confirmation, last-notification and
last-digest times, never the pending confirmation token's hash;
`workMailConfirmations` carries the confirmation history, one row per
confirmation mail with the address digest and send time. The first
`delete` and the first `remove-forge` are dry runs; `--confirm` performs them.
`unregister --github-user-id <github-user-id> [--confirm]`, `distribute-team
[--team <uuid> [--allocate <account-uuid>=<points>]... [--confirm]]` and the
`--release-teams` and `--allocate <account-uuid>=<points>` flags of `delete` and
`remove-forge` run through the same invocation, dry run first ("Sponsors and
moderators" below). Exit codes: `0` the command succeeded (an export, a
deleted-lead team listing, or a confirmed deletion, removal, unregistration or
distribution); `1` it refused or failed — an unknown
account (`UNKNOWN_ACCOUNT`, from `export`, `delete` and `unregister`), a
refusal (`SPONSOR_BLOCKED`, `TEAM_LEAD_BLOCKED`, `ALLOCATION_REFUSED`,
`UNKNOWN_TEAM` or `LEAD_NOT_DELETED`), an
unregistration that left a registration live (`UNREGISTER_INCOMPLETE`), a
command error reported as `ACCOUNT_COMMAND_FAILED`, or a failure to close the
database connection (`CLOSE_FAILED`); `2` the arguments violate the grammar;
`3` the dry run completed without changing anything.

### What deletion scrubs

- The GitHub login is replaced with the tombstone `(deleted account)`, and the
  avatar and the stored GitHub OAuth token are cleared.
- The account's API token is deleted, so its hash stops authenticating at
  once.
- GitLab identities keep their instance URL and numeric id — the fold
  attributes authorship by them — but their token is cleared, their login is
  tombstoned, and `token_failed_at` is stamped, so the dashboard asks for a
  re-link if the person signs in again.
- The work-mail address, any pending confirmation, and the account's
  work-mail confirmation history are deleted.
- A moderator's role resets to member (see "Sponsors and moderators" below).
- The account is stamped with `deleted_at`.

### What deletion keeps

The account's `id`, its `github_user_id` and GitLab numeric ids stay, because
the fold attributes work by them. Every ledger row stays too, including the
GitHub-reported login copies on settlements and pull requests, which
reconciliation keeps refreshing from GitHub after deletion.

### Sponsors and moderators

Deletion is refused while the account sponsors any registration that has not
been unregistered (`SPONSOR_BLOCKED`, naming each repository). To proceed,
the sponsor unregisters each named repository from the dashboard; a handover
is unregister, then the new sponsor registers.

For a sponsor who cannot sign in, the operator unregisters instead:
`unregister --github-user-id <id>` is a dry run that lists every registration
the account still sponsors — the set `SPONSOR_BLOCKED` names,
moderation-deactivated ones included — and `--confirm` unregisters each with the
dashboard's own store write, after which `delete` passes the sponsor check (a
team the account leads is cleared as below). It makes no forge call and moves no
credit. Before each write it queues the registration's webhook in the
abandoned-webhook cleanup, unless the registration was made through the GitHub
App or holds no hook id; the record is saved first, so a failed write leaves a
record behind. The drain can clear a record without deleting the hook, and does
so while the registration still holds that hook. Each registration commits on its own, so a run that fails midway leaves
the earlier ones unregistered: rerun it. A registration whose write the store
answers with anything but `UNREGISTERED` or `ALREADY_UNREGISTERED` (its sponsor
changed after the listing, for one) makes the outcome `UNREGISTER_INCOMPLETE`,
exit 1, with every registration's answer listed.

Known limitation: the webhook may stay on the forge. The queued record is
worked off by the cleanup drain that runs at a later registration or dashboard
unregistration (`drainAbandonedWebhooks` in `src/lib/repositories/register.ts`),
with that request's actor and credential. The drain clears a record without
deleting the hook when that credential cannot see the repository, and counts a
404 answer to its delete as the hook gone; a GitLab record stays until a drain
runs beside a linked identity for the same instance. So when the later actor
cannot see or administer the repository, the record is cleared with the hook
undeleted and no trace of it remains in Overflow.

After the sponsor check, deletion is refused while the live account leads a team
that has another current member (an open membership other than the lead's own, a
deleted account's included) or a positive balance (`TEAM_LEAD_BLOCKED`, naming
the team). To proceed, the lead removes the members and distributes the balance
on `/team`, where the lead may take it. A negative team balance does not block:
no team-page control can raise it, and it stays with the deleted account. An
allowed deletion removes the open invitations to the account and from its team,
and leaves the team row and the lead's own membership in place, so
the team returns with the account at a later sign-in. The operator's `delete` and `remove-forge` refuse a
live lead the same way (an already-deleted lead's account goes through).

For a lead who cannot sign in, the operator adds `--release-teams` to `delete`
or `remove-forge`. In the one transaction that erases the account it releases
every team a live matched account leads: the operator states where the balance
goes with one `--allocate <account-uuid>=<points>` per member who receives
points, keyed by the member's `users.id` (the lead may take points, as on
`/team`). For a team with
a positive balance the amounts must be whole, non-negative numbers naming
open members of that team, each once, and sum exactly to the balance read under
the team's lock; for a team whose balance is zero or negative no amount may be
positive. A zero amount is accepted and writes nothing. The release writes each
distribution as a lead's distribution on `/team` does, then ends every open
membership but the lead's own. The lead's membership and the team's leadership
stay, so the team returns with the account at a later sign-in. `--allocate`
without `--release-teams` is a usage error. A sponsor is still refused first
(`SPONSOR_BLOCKED`), with nothing written: unregister, then release.

Run it with `--release-teams` and no `--allocate` first: against a positive
balance the answer is `ALLOCATION_REFUSED` with reason `SUM_MISMATCH`, listing
each team, its balance and its open members, which is what the allocation is
built from. The other reasons are `DUPLICATE_ACCOUNT` and `NOT_AN_OPEN_MEMBER`
(`INVALID_POINTS` also exists, but the command line never reaches it: it rejects
a negative, fractional or unsafe amount as a usage error, exit 2, before any
database access); a refusal writes nothing, dry run or confirmed. The dry
run with an allocation is `PLANNED` (exit 3) and carries a `teamRelease` plan
(each team's distributions and the memberships that would end); `--confirm`
answers `DELETED` or `REMOVED` carrying the same plan. If a credit to a team
commits after its balance was read but before the release's own re-read of the
blocking check, so that the team still blocks once released, the transaction
rolls back whole and the command reports `ACCOUNT_COMMAND_FAILED`: rerun it to
read the new balance. A credit still uncommitted at that re-read lands on the
team after the erasure, for `distribute-team` below. Without `--release-teams`
the refusal is as before.

Work merged while someone was a member of a team, but settled after its lead's
erasure (by the fold, by an identity claim, or by a settlement still uncommitted
while the release ran), still credits the team: the fold credits the team the
author belonged to at the merge, and an identity claim does the same. The same
holds after a lone lead's erasure without `--release-teams`. `distribute-team`,
for a team whose lead account is deleted, is the operator's route to that
balance. With no flag it lists, by name, every such team whose balance is
positive, with its id, name, lead, balance and recipients (`{"teams": [...]}`,
exit 0). The recipients are every account ever a member of the team, live or
deleted (each marked `deleted`), the deleted lead included; a share to a deleted
account sits on its personal balance, like any erased person's credit, and
returns with the account at a later sign-in. `distribute-team --team <uuid>`
takes one `--allocate <account-uuid>=<points>` per recipient who receives
points: whole, non-negative amounts naming recipients of that team, each once,
summing exactly to the team's balance, or to zero when the balance is zero or
negative. A zero amount is accepted and writes nothing. The command locks the
team row, as a lead's distribution on `/team` does, and the lead's account row,
so a distribution or a sign-in in progress is waited out; it then re-reads the
lead's deletion and the balance in the same transaction that writes. A
settlement does not wait on the team's lock, so one committing after that
re-read stays on the team, which the listing then names again. Without
`--confirm` the answer is `PLANNED` (exit 3), carrying the team and its
distributions; with it, `DISTRIBUTED` (exit 0) writes each positive amount as a
lead's distribution on `/team` does. A team that does not exist is
`UNKNOWN_TEAM` and a team whose lead account is live is `LEAD_NOT_DELETED`, each
carrying only the `teamId`; an allocation that breaks the rules is
`ALLOCATION_REFUSED` with reason `SUM_MISMATCH`, `DUPLICATE_ACCOUNT` or
`NOT_A_MEMBER`, carrying the team as read under the lock. All three exit 1 and
write nothing, dry run or confirmed (`INVALID_POINTS` also exists, but the
command line rejects such an amount first, as above). Run it with `--team` and
no `--allocate` first: against a positive balance the answer is
`ALLOCATION_REFUSED` with reason `SUM_MISMATCH`, carrying the balance and
recipients the allocation is built from. `--allocate` or `--confirm` without
`--team`, or a `--team` that is not a UUID, is a usage error (exit 2) before any
database access. It ends no membership and hands over no leadership: the team
keeps the deleted account as its lead.

Deletion resets a moderator's role to member; an id in
`OVERFLOW_MODERATOR_GITHUB_USER_IDS` is promoted again at its next sign-in, so
removing a configured moderator for good also takes the id out of that entry.

### After deletion

A deletion from the dashboard signs that browser out at once. Other signed-in
sessions end at their next request whose account lookup succeeds; until then
member pages and the member routes that re-read the account from the database
refuse it. API tokens stop at once. A later GitHub sign-in re-registers the
account and re-links its history. Deletion does not revoke the OAuth grant on
GitHub; the person revokes that at <https://github.com/settings/applications>.

### Backups

Database dumps taken before the deletion keep the pre-deletion data until each
dump is pruned once it is more than 14 days old — in practice about 15 days.
Pruning runs only after a later backup succeeds, so dumps taken before a
deletion can be kept longer while backups are failing; see
[backup retention](deploy/backup-restore.md#d-backup-location-and-retention).
A nightly encrypted copy of the backups also carries pre-deletion data off the
host to a private Discord channel for 14 days; see
[the encrypted off-host copy](deploy/backup-restore.md#i-the-encrypted-off-host-copy).

## Continuous integration

GitHub Actions runs the complete gate on pushes to `main`, pull requests targeting `main`, and manual dispatches; the privileged pull-request producers use `main`'s definitions, so a pull request that edits its own workflow files cannot shape the job that judges it. `.github/workflows/ci-pr.yml` produces `verify` with a whole `on:` set of `{workflow_run}`, starting only on `pr suite` completion. `.github/workflows/pr-gates.yml` produces `actionlint`, `ratchet-guard`, `secret-scan` and `dependency-audit` with a whole `on:` set of `{pull_request_target}`. Pushes to `main`, daily scans and manual dispatches use their separate producer files: `ci.yml`, `actionlint.yml`, `ratchet-guard.yml`, `secret-scan.yml` and `dependency-audit.yml`. On manual dispatches and on every push to `main` except one that `scripts/ci_records.py classify` calls records-only, `.github/workflows/ci.yml` runs the test suite through `Nitjsefnie-Actions/test-ratchet`: a `plan` job splits the test files into shards, a `test` matrix job runs each shard with coverage against PostgreSQL 17 with migrations applied, and a `report` job merges the shards' coverage and gates it against the floor in `.github/ci-thresholds.json`. The `verify` job reads the results of `test`, `record-source` and `report`: on these runs it fails unless `test` and `report` succeeded and `record-source` was skipped. It then uses the pinned Node and pnpm versions, applies migrations, and runs `pnpm lint`, `pnpm typecheck`, `pnpm build`, and the page-geometry check, `node scripts/check-page-geometry.mjs`, against the built output. On a pull request the pull request's own code — install, migrations, tests with coverage, lint, typecheck, build and page geometry — runs only in the `pr suite` workflow (`.github/workflows/pr-suite.yml`), under `pull_request` with a read-only token, no secret and no required context of its own. The `verify` job of `.github/workflows/ci-pr.yml` then executes no pull-request code: it checks out `main`'s tip, reads the triggering suite run by id from the API and requires its exact workflow path, pull-request event and successful completion. It binds one open PR by head repository, branch and SHA, forks included; missing, ambiguous and moved heads fail. It materialises the resolved PR head merged into its current base as a detached worktree outside its workspace, and runs `main`'s copies of the gate scripts over that tree as data — conflict markers, migration immutability (which rejects an edit to a migration file that has already reached `main` — a migration, once on `main`, never changes) and legal-revision currency — and the pinned `Nitjsefnie-Actions/commit-scopes` action over it for commit scopes. The suite awaiter reads that exact `pr suite` run and one same-head run listing, without polling. It requires success at the resolved head SHA and refuses any higher-id suite run or later run attempt. Its test-ratchet `report` step then reads that run's coverage artifacts as data and gates them against the floors in `.github/ci-thresholds.json` at the pull request's base, and any floor the pull request raises or adds; with `records-only-rise` it refuses a thresholds file that lowers, removes or loosens a record. The ratchet documents check, which rejects a pull request that would relax the performance budget, is the `ratchet-guard` job of `.github/workflows/ratchet-guard.yml` on `main` pushes and dispatches and of `.github/workflows/pr-gates.yml` on pull requests. Verify's static gates judge the resolved head merged with the current PR base. Its last step, base freshness, compares the head/current-base merge-base with `main`'s current tip: on main's linear history that fork point is never newer than the suite's tested base, so the comparison covers every potentially untested advance and certifies the run only when the advance touched none of the files the pull request changes — such an advance carried its own required checks — and refuses an overlapping advance or a failed or unrepresentative comparison; pushes to `main` judge `main` itself and skip it. The `comment-share` job of `.github/workflows/comment-share.yml` also runs `Nitjsefnie-Actions/freshness` on every pull request, which fails a pull request whose head lacks a commit of the default branch that touches a file a required check reads.

A records-only push to `main` takes a shorter path through `ci.yml`. The `postgres-image` job of every `ci` run runs `scripts/ci_records.py classify`, which calls a push to `main` records-only when the tip it replaced is an ancestor of the pushed tip and the diff between the two is not empty and touches nothing outside `.github/size-baseline.json`, `.github/comment-share.json`, `.github/ci-thresholds.json` and `.github/test-times.json`; a manual dispatch is never records-only. On a records-only push the `record-source` job looks for the earlier `main` push whose `ci` run tested the same code: it walks back from the replaced tip, passes commits that have no `ci` push run and records-only runs whose `record-source` started, and takes the first run left, waiting while that run is still testing. Once that run's `plan` and every `test` shard have succeeded and it lists as many unexpired `test-ratchet-` artifacts as it has shards, `record-source` outputs its run id; `plan` and `test` are then skipped on the pushed tip, and `report` reads that earlier run's artifacts and gates their coverage against the floor in the pushed tip's `.github/ci-thresholds.json`. When that run cannot be borrowed, because its `plan` or a shard did not succeed in its current attempt or because it ended without a full set of successful shards and artifacts, `record-source` outputs an empty run id and the pushed tip runs its own `plan` and `test` matrix, whose artifacts `report` reads. On a records-only push `verify` fails unless `record-source` and `report` succeeded and `test` was either skipped or successful, and then runs the same steps as on any other push, on the pushed tip itself. If `record-source` itself fails, `report` is skipped and `verify` fails. [The checks](CONTRIBUTING.md#the-checks) in `CONTRIBUTING.md` describes the same path for contributors.

The `report` job of `ci.yml` raises the coverage records on a push to `main` whose gate passed and whose shards all passed: when the figure beats the recorded `measured` by more than the thresholds file's `hysteresis`, it commits the new `measured` and `floor` to `.github/ci-thresholds.json`, and the test run times to `.github/test-times.json`, as `chore(ratchet): update the test-ratchet records`, pushed with the `main-push` environment's `MASTER_PUSH_DEPLOY_KEY`. That job checks out the pushed commit and runs only the action, no repository or dependency code.

The `actionlint` jobs of `.github/workflows/actionlint.yml` and `.github/workflows/pr-gates.yml` — the latter has a whole `on:` set of `{pull_request_target}` — validates and security-checks the workflow definitions themselves: `actionlint` checks workflow correctness, and `zizmor` their security posture, with `zizmor`'s install hash-pinned from `.github/requirements-zizmor.txt`, so the gate refuses any downloaded artifact matching no known hash. Its pull-request leg fires `pull_request_target`, so the definition, checkout and tools come from `main`'s tip, while the pull request's own workflow files enter only as data — fetched as git objects and extracted into `.github/workflows-pr/` with `git show`, never checked out, installed or executed — so the gate that judges them is never shaped by them. All actions are commit-pinned and checkout credentials are not persisted.

Required contexts and their producing workflow paths are recorded in [.github/required-checks.json](.github/required-checks.json): `verify`, `actionlint`, `ratchet-guard`, `secret-scan`, `dependency-audit`, `comment-share` and `size-baseline`. The other workflows below provide additional checks, comments or detection signals; they are not additional required contexts in that map.

| Workflow file (under `.github/workflows/`) | Role and trigger |
| --- | --- |
| `ci.yml` | `ci`: produces `verify` for pushes to `main` and manual dispatches, running the migration, test, static and production-build gates described above; a records-only push gates an earlier push's test artifacts instead of running its own test matrix, unless none can be borrowed. |
| `pr-suite.yml` | `pr suite`: runs pull-request code, migrations, tests, lint, typecheck, build and geometry checks on PRs targeting `main`; its test-ratchet `test` jobs upload the coverage artifacts the trusted consumers read, and its `report` job gates them. |
| `ci-pr.yml` | `ci pull request`: on `pr suite` completion, validates the suite and PR binding, checks the merge tree as data and applies the test-ratchet coverage gate and the base-freshness gate to produce `verify`; its `comment` job posts the test-ratchet coverage comment and publishes a `coverage comment` check on the PR head. |
| `pr-gates.yml` | `pr gates`: on `pull_request_target` for `main`, produces `actionlint`, `ratchet-guard`, `secret-scan` and `dependency-audit` using trusted tools with PR content treated as data. |
| `actionlint.yml` | `actionlint`: checks workflow correctness and security with actionlint and zizmor on `main` pushes and manual dispatches; the PR producer is `pr-gates.yml`. |
| `ratchet-guard.yml` | `ratchet guard`: checks the performance budget document against its trusted baseline on `main` pushes and manual dispatches; the PR producer is `pr-gates.yml`. |
| `secret-scan.yml` | `secret scan`: scans full history with `Nitjsefnie-Actions/secret-scan`, uploads a findings report and checks that `.gitleaksignore` names reachable commits on `main` pushes, daily and on manual dispatch; the PR producer is `pr-gates.yml`. |
| `dependency-audit.yml` | `dependency audit`: produces the lockfile advisory gate on `main` pushes, daily and on manual dispatch, without a project install or build; an unchanged-manifest push can take its green fast path. The PR producer is `pr-gates.yml`. |
| `ledger-relay.yml` | `ledger relay`: mirrors the required producers' completions under the Ledger App and sweeps every ten minutes or on manual dispatch; see below. |
| `code-scanning.yml` | `code scanning`: runs CodeQL for JavaScript/TypeScript and Actions on PRs to `main`, weekly, on manual dispatch and on `main` pushes, except that its `analyze` job is skipped on a push `scripts/ci_records.py classify` calls records-only; findings are a Security-tab triage signal. |
| `scorecard.yml` | `scorecard`: publishes OpenSSF Scorecard results and SARIF for the upstream default branch weekly and on manual dispatch; it has no PR trigger. |
| `event-policy.yml` | `Actions event policy`: runs the event-policy check on `main` pushes, daily and on PR opening, synchronization or reopening; the PR job uses the read-only workflow token. |
| `pr-gate.yml` | `pr gate`: on PR opening, editing, reopening, each push or readiness, runs the contribution-policy action with commit-attribution and Conventional Commits enforcement for non-bot, non-draft PRs; a failing PR gets one comment listing the reasons and a failing check, and the action never closes or reopens a PR. |
| `size-baseline.yml` | `size baseline`: on pull requests and `main` pushes, runs the shared size-ratchet action and produces the required `size-baseline` context. A pull request fails when a file grows past its record in `.github/size-baseline.json` or an unrecorded file crosses its ceiling; a `main` push lowers the records and commits them with the `main-push` environment's deploy key. |
| `pin-guard.yml` | `pin test screen`: on PR opening, each push, reopening or readiness, screens the pull request's test files for assertions that pin a dependency version, tag, SHA or digest, and lists candidates as review comments plus one status comment. It is advisory and not a required check. |
| `claim.yml` | `claim`: responds to non-bot `/claim`, `/unclaim` and `/release` issue comments, including a declining reply on PRs; it manages issue assignments rather than a required check. |

### Differences from the sibling repositories

The repositories under `Nitjsefnie-Actions` share one CI shape; `Nitjsefnie-Actions/commit-scopes` is the reference copy. The differences kept on purpose include:

- `scorecard.yml` uploads its artifact in two attempts. `actions/upload-artifact` rethrows a network error without retrying, so the first attempt may fail and the second overwrites what it left. `secret-scan.yml` and `pr-gates.yml` upload their findings reports the same way.
- `pin-guard.yml` sets `cancel-in-progress: false`. A cancelled run can leave a partial review that no later run removes.
- `comment-share.yml` and `size-baseline.yml` put all pull-request runs in one repository-wide group each, with `cancel-in-progress: false` and `queue: max`. Both produce required contexts. One run at a time bounds the runner use, and the queue keeps another pull request's pending run, which the default single slot would cancel. Their pushes to `main` key on the commit SHA.
- `comment-share.yml` also runs `Nitjsefnie-Actions/freshness`, because its job is already a required context.
- `actionlint` is split. The pull-request leg is a job in `pr-gates.yml` under `pull_request_target`, so `main`'s definitions judge the change; `actionlint.yml` checks `main`. The `main` leg is grouped per SHA and never cancelled, because the deploy gate reads the conclusion of every merged SHA.
- `actionlint.yml` installs no PyYAML. The reference needs it only to read a composite action's `action.yml`, and this repository ships none. ShellCheck over `scripts/*.sh` is not part of `actionlint.yml` either: it runs in the `shellcheck` job of `ci.yml` and in the `suite` job of `pr-suite.yml`.
- The workflow files have their own names and split. The reference copy uses `codeql.yml`, `secrets.yml`, `audit.yml`, `tests.yml`, `lint.yml`, `types.yml` and `test-ratchet-comment.yml`; this repository uses `code-scanning.yml`, `secret-scan.yml`, `dependency-audit.yml`, `ci.yml`, `ci-pr.yml`, `pr-suite.yml`, `pr-gates.yml` and `ratchet-guard.yml`. `.github/required-checks.json` pins the required contexts to workflow file paths, `ledger-relay.yml` starts on the producers' workflow names, and `ci-pr.yml` starts on the name `pr suite`, so a rename would move the merge and deploy gates and gain nothing. `code-scanning.yml` is in none of these lists; its name is kept with the rest. The tests, lint and type check that the reference copy splits over several files run in one workflow here, together with the build: `pr-suite.yml` on a pull request, `ci.yml` on `main`.
- `event-policy.yml`, `advisory-tracking.yml` and `ledger-relay.yml` have no counterpart in the reference copy. The first checks that the repository's Actions policy admits the events the pull-request gates and the relay run on, the second lists on a tracking issue the advisories against `main`'s lockfile that have no disposition yet, and the third is the [required checks relay](#required-checks-relay).
- The merge-conflict marker check and the commit-scope check are steps of `actionlint.yml` in the reference copy. Here they are steps of the `verify` job, which is already a required context: the marker check in both `ci.yml` and `ci-pr.yml`, the commit-scope check in `ci-pr.yml` only.
- `size-baseline.yml` sets `overrides` and `exclude`. The ceilings are this repository's own; [File size is ratcheted](CONTRIBUTING.md#file-size-is-ratcheted) in `CONTRIBUTING.md` lists them. `.github/`, `docker-compose.yml`, `pnpm-lock.yaml` and `pnpm-workspace.yaml` are excluded because they are orchestration and pnpm graph files, not source.
- `.github/ci-thresholds.json` sets `gap` to 1 and `hysteresis` to 0.5, where the action's defaults are 1.5 each. The floor therefore stays closer to the measured coverage and rises after a smaller gain; the defaults would lower the next floor a raise writes. The JavaScript floor is this repository's own measurement.

### Required checks relay

The `ledger relay` workflow (`.github/workflows/ledger-relay.yml`) re-posts the required checks as check-runs owned by the Overflow Ledger GitHub App: when a run of `ci`, `ci pull request`, `actionlint`, `ratchet guard`, `secret scan`, `dependency audit` or `pr gates` completes, `scripts/ledger-relay.ts` reads `.github/required-checks.json` from its own checkout (the trusted main tip), decides each context whose pin names the triggering run's path from that run's job records — a pin may name several workflow paths, and each required context has a main-push producer and a privileged pull-request producer — highest attempt wins, a non-success wins an attempt tie, a pending job posts as pending, a renamed producer posts failure — and posts one check-run per context against the producer's attested head SHA, so branch protection can pin each required context to the App instead of the github-actions app. The job runs in the `overflow-ledger` environment and needs its `LEDGER_APP_KEY` secret (the App's private key, which also carries the Actions read and Checks write permissions); the App and installation ids are pinned in the workflow. When a run's relay posting died, dispatch the workflow with the id of the newest completed producer run on the affected SHA to re-post it — the newest App check-run for a context decides, so the newest producer run is the one to name. Every start also sweeps eligible completed producers whose App posting is missing and eligible cancelled producers whose PR head is still live; the latter can be rerun. Starts share one serialized concurrency group with `cancel-in-progress: false`: one runs and one waits, and a newer arrival replaces the waiting one, whose producer the next sweep then attests. A dispatch with a run id can be replaced too, so check that it ran. A ten-minute scheduled start runs the sweep even without a new producer completion; manual dispatch without a run id is also sweep-only. A missing App posting can therefore heal on a scheduled or later producer-triggered start, while dispatch with a completed run id remains the explicit recovery path. When a merge is refused, read the reason with `gh pr merge`: a raw `POST /pulls/N/merge` answers 404 when the base policy blocks, while `gh pr merge` surfaces the actual policy error, so the REST route reports "not found" where the truth is "policy". The relay job is never named after a required context: protection matches a required check by name and app, so a same-named job under the github-actions app would satisfy protection without the App's identity, and `tests/ci/required-checks.test.ts` holds every pinned name to exactly one producing job in every pinned file, and none anywhere else. `pr gates` fires `pull_request_target`; `ci pull request` fires `workflow_run` on suite completion. Both execute `main`'s workflow definitions and a pull request that edits its own workflow files cannot shape the job that judges it; the relay accordingly mirrors onto the App the job records of main-defined runs, and never relays a `pull_request` producer run. `comment share` and `size baseline` run on `pull_request`, so they do not start the relay, and branch protection takes their contexts from the github-actions app. For `ci pull request`, the relay API-validates the producer's path, event and repository id, parses its exact `verify for pr suite run <id>` display title, resolves that upstream suite run by id and posts on its head SHA, never the verify run's own default-branch head SHA. It rechecks supersession before posting: a higher-id suite run at the same head, or an upstream rerun started after verify was created, makes the old mirror or orphan an exit-0 skip with no check-run POST, so late older results cannot replace newer decisions. Every gate script those runs execute is `main`'s copy, reading the pull request's tree only as data, so replacing a gate script in a pull request changes the tree being judged, not the judge. The pull request's one remaining control is its own test content: the suite verdict and the coverage numbers come from the pull request's own code running in `pr suite`, and a floor the pull request raises in its own thresholds file is gated as raised, while `records-only-rise` refuses one it lowers or loosens. That residual stays visible in review and the App posting leaves it unchanged; the design accepts it and keeps it visible in every review.

## Environment reference

`.env.example` documents every required application setting. The table below
covers the application's runtime settings, including optional settings, the
debug flag and framework or systemd values the source reads. Deployment and
build uses of these values, and Compose inputs, follow in a separate table.
Neither table covers variables read only by surrounding tooling, such as the
shell's `PATH`.

| Variable | Purpose |
| --- | --- |
| `OVERFLOW_DATABASE_URL` | PostgreSQL connection string |
| `OVERFLOW_DATABASE_STATEMENT_TIMEOUT_MS` | Optional deadline in milliseconds for every statement the database work pool runs, enforced by the server; defaults to 600000 (ten minutes) when unset, while a set-but-invalid value — empty, non-numeric, negative or zero — is an error at client construction, not a fallback |
| `OVERFLOW_DATABASE_CONNECT_TIMEOUT_SECONDS` | Optional deadline in whole seconds for a new database connection, from connecting to the server's first ready response, in both database pools; defaults to 5 when unset and accepts at most 2147483 (the longest deadline Node's timer can hold), while a set-but-invalid value — empty, non-numeric, negative, zero or above that maximum — is an error at client construction, not a fallback, and there is no value that disables it. It also sets how long a database that stopped answering is waited for: while a pool is in use, a connection of its own asks the database every five seconds, and five seconds plus this deadline without an answer reject every waiting query and open both pools anew |
| `AUTH_SECRET` | Auth.js session signing secret |
| `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET` | GitHub OAuth application credentials |
| `OVERFLOW_TOKEN_ENCRYPTION_KEY` | OAuth-token encryption key |
| `OVERFLOW_TOKEN_ENCRYPTION_KEY_PREVIOUS` | Optional decrypt-only previous key, set only while rotating `OVERFLOW_TOKEN_ENCRYPTION_KEY` by [deploy/README.md section 11](deploy/README.md#11-rotating-the-credential-encryption-key); unset or empty means none, a malformed value is an error |
| `OVERFLOW_APP_URL` | Public application URL; its origin is the only one browser mutations may come from, and a missing or malformed value refuses every one of them. In production, with all four host-trust overrides below unset, parsing a valid, non-opaque origin enables Auth.js's boolean `trustHost` flag; that flag does not compare incoming sign-in requests against this origin |
| `AUTH_URL`, `AUTH_TRUST_HOST` | Optional overrides of Auth.js's boolean `trustHost` flag: the first defined value in `AUTH_URL`, `AUTH_TRUST_HOST`, `VERCEL`, `CF_PAGES` order enables the flag when non-empty and disables it when empty, bypassing the `NODE_ENV`/`OVERFLOW_APP_URL` fallback. A non-empty `AUTH_URL` must parse as a URL and also rewrites the incoming auth request's URL origin to that URL's origin; leave all four unset to use the fallback described below |
| `VERCEL`, `CF_PAGES` | Optional hosting-platform trust flags; after `AUTH_URL` and `AUTH_TRUST_HOST`, the first defined value in this order decides sign-in host trust by whether it is non-empty. When all four are unset, the `NODE_ENV`/`OVERFLOW_APP_URL` fallback applies |
| `NODE_ENV` | Runtime mode, set to `production` by the systemd unit. With all four host-trust overrides above unset, Auth.js's boolean `trustHost` flag is true in production only when `OVERFLOW_APP_URL` parses to a valid, non-opaque origin, and is true unconditionally in other modes |
| `NEXT_RUNTIME`, `NEXT_PHASE` | Framework markers: only `NEXT_RUNTIME=nodejs` loads Node startup wiring and permits background reconciliation; missing or other runtime values do not. `NEXT_PHASE=phase-production-build` suppresses background reconciliation, while other or unset phase values leave it eligible unless explicitly disabled |
| `JOURNAL_STREAM` | Optional systemd journal stream identity (`device:inode`); only a valid value matching stderr enables journal priorities for `console.error` (3) and `console.warn` (4). Unset, malformed or mismatched values leave the console unchanged |
| `OVERFLOW_NEXT_DIST_DIR` | Also read at runtime by the third-party-notices route: selects the release directory containing `third-party-notices.txt`, trimming the value and defaulting to `.next` when unset or blank. The resolved release is pinned at first use. Keep it unset for the documented production service; its build use is described below |
| `OVERFLOW_GITHUB_WEBHOOK_URL`, `OVERFLOW_GITLAB_WEBHOOK_URL` | Public callback base URLs; registration adds a scoped `hook` UUID |
| `GITHUB_REGISTRATION_APP_ID`, `GITHUB_REGISTRATION_APP_PRIVATE_KEY_PATH` | Optional separate registration App id and PEM RSA key path. Either unset or empty disables App-based registration. A configured unreadable, unparseable or non-RSA key throws at wiring time. See [GitHub OAuth and webhooks](#operating-an-instance-github-oauth-and-webhooks) for setup |
| `OVERFLOW_GITHUB_REGISTRATION_APP_SLUG` | Optional public slug of the registration App; the landing and registration pages link its install page. Unset or invalid shows no link. |
| `OVERFLOW_GITHUB_REGISTRATION_APP_WEBHOOK_SECRET` | Secret shared with the registration App's webhook settings for `POST /api/github/app-webhook`. Unset or empty answers deliveries with HTTP `503` (fail-closed) |
| `PUBLIC_DESTINATION_DENY_CIDRS` | Optional override of the outbound fetch guard's deployment deny list: comma-separated bare IP addresses or CIDR subnets, trimmed, with invalid entries rejected. Empty or blank explicitly selects an empty list. Unset defaults to the host's public interface addresses; unavailable interface enumeration warns and defaults to an empty list, so restricted deployments must supply their public addresses explicitly |
| `CONTROLLER_NAME`, `CONTROLLER_ISSUES_URL`, `CONTROLLER_SENSITIVE_URL` | Optional controller identity and request channels the legal pages (`/account-data`, `/terms`) render; the defaults are the hosted instance's — the maintainer personally, the project's public issue tracker, and GitHub's private vulnerability reporting form — and they render only where `OVERFLOW_APP_URL`'s origin is `https://overflow.nitjsefni.eu`, so any other origin renders the plain self-hosted statement plus exactly the channels configured here, and an unset variable publishes nothing rather than the maintainer's channel. Blank values read as unset |
| `OVERFLOW_MODERATOR_GITHUB_USER_IDS` | Comma-separated moderator GitHub account ids (`gh api users/<login> --jq .id`); `MODERATOR_GITHUB_LOGINS` is not read |
| `OVERFLOW_PRIVILEGED_PROXY_SECRET` | Optional shared secret the reverse proxy echoes in `x-privileged-proxy-secret` on proxied requests (operator steps in [deploy/README.md section 13](deploy/README.md#13-verifying-the-privileged-action-journals-client-addresses)); a privileged-action journal entry's client address is recorded verified only when that header equals this value and the value is set and non-empty, and an unset or empty value keeps every entry's address recorded but marked unverified |
| `OVERFLOW_GITHUB_GRAPHQL_BUDGET_RESERVE` | Optional GraphQL admission threshold for new worker passes; the bare `GITHUB_GRAPHQL_BUDGET_RESERVE` is read when this is unset; defaults to 500, malformed values fall back to 500, and `0` disables the hold. A very large value is deliberately restrictive; see Reconciliation for scope and restart instructions. |
| `OVERFLOW_RECONCILIATION_SWEEP_PAGE_CEILING` | Optional per-pass bound on a held sweep pass's absence-listing records; defaults to 1000. Missing, blank, malformed, nonpositive or unsafe-integer values fall back to 1000; a record past the ceiling is not kept, so a later run lists those subjects again. |
| `OVERFLOW_RECONCILIATION_SWEEP_REQUEST_BUDGET` | Optional per-sponsor bound on the GitHub requests a sweep fold may send, reset with the sponsor's sweep window and split evenly across the sponsor's active repositories; a repository past its share in a window borrows only while no sibling with a due budget-bound job is under its own share; defaults to 3000, and missing, blank, malformed, nonpositive, unsafe-integer or above-2147483647 values fall back to 3000. The bare `RECONCILIATION_SWEEP_REQUEST_BUDGET` is read when this is unset. See Reconciliation. |
| `OVERFLOW_RECONCILIATION_SWEEP_WINDOW_MINUTES` | Optional length of each sponsor's sweep window in whole minutes, for example `90`: the sweep request budget resets, a spent sponsor is held, and the sponsor's repositories are spaced on this window, and the account-data notice states it; defaults to six hours, and missing, blank, malformed, nonpositive or unsafe-integer values fall back to six hours. A change takes effect on restart. See Reconciliation. |
| `OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG` | Optional diff-only threshold: a sponsor is diff-only when the sum of stored issue and pull-request counts over its active repositories strictly exceeds it; defaults to 1000, and missing, blank, malformed, nonpositive or unsafe-integer values fall back to 1000. See Reconciliation. |
| `OVERFLOW_CONTRIBUTOR_MAIL_SMTP_URL` | Optional contributor work-mail transport, `smtps://<user>:<password>@<host>[:<port>]` (implicit TLS, port 465 by default, certificate verified); user and password are required, and a loopback or `localhost` host, `smtp.gmail.com` and `smtp.googlemail.com` are refused. One of the three variables that together enable work mail; see [Contributor work mail](#contributor-work-mail) |
| `OVERFLOW_CONTRIBUTOR_MAIL_FROM` | Optional From address for contributor work mail, a dedicated sending identity, never the alert mailbox; must pass the same address validation as a member's address. Rendered on the account-data notice when work mail is enabled |
| `OVERFLOW_CONTRIBUTOR_MAIL_DAILY_LIMIT` | Optional positive integer ceiling on all contributor work mail per UTC day, confirmations and digests together, set below the transport's daily limit; no default. Work mail is enabled only when this and the two variables above are all valid; a partial or invalid set leaves it off and logs one startup warning per bad variable, naming the variable and never its value |
| `OVERFLOW_DISABLE_RECONCILIATION_SWEEP` | Any non-empty value turns off the reconciliation worker and its sweep — the whole of automatic reconciliation; jobs still accumulate and nothing drains them (see Reconciliation) |
| `OVERFLOW_SKIP_STARTUP_RECONCILIATION` | Exactly `1` skips the reconciliation sweep a restart runs at startup, as a temporary deploy override; it also skips the incremental fold of every repository after the start, so missed deliveries stay unrecovered until the recurring sweep, a later delivery or a manual reconciliation — a sponsor over the diff-only backlog threshold gets only incremental sweep slots (see Reconciliation) — and any other value keeps the startup sweep on |
| `OVERFLOW_DEBUG_GITHUB_COST` | Debug-only, do not set in production: any non-empty value makes the GitHub client log the point cost and remaining balance of an issues-page query whose response carries a rate-limit reading |
| `OVERFLOW_RATE_LIMIT_EXPORT_PER_HOUR` | Optional per-identity hourly bound for `POST /api/account/export`; defaults to 3. Configured strings use JavaScript `Number` syntax: ordinary decimal/fractional and exponent notation, hexadecimal `0x`, binary `0b` and octal `0o`, with surrounding whitespace allowed. Non-finite, non-numeric and below-one values fall back to the default; every accepted capacity is at least one token. The prefixed name wins over its legacy unprefixed name, including a defined empty value; legacy-only settings remain readable. One of the five expensive-route bounds (with the repositories, tokens, forge-identities and overrides rows below): each value is one acting credential's burst per hour, refilled steadily at value/60 per minute and keyed by the credential that acts — the session's account id, or the API token's issuance id — shared with the MCP dispatch of the same operation |
| `OVERFLOW_RATE_LIMIT_REPOSITORIES_PER_HOUR` | Optional per-identity hourly bound for `POST`, `PATCH` and `DELETE /api/repositories`; defaults to 10. Same derivation, keying and fallback as the export bound |
| `OVERFLOW_RATE_LIMIT_TOKENS_PER_HOUR` | Optional per-identity hourly bound for `POST /api/tokens`; defaults to 5. Same derivation, keying and fallback as the export bound |
| `OVERFLOW_RATE_LIMIT_FORGE_IDENTITIES_PER_HOUR` | Optional per-identity hourly bound for `POST` and `DELETE /api/forge-identities`; defaults to 5. Same derivation, keying and fallback as the export bound |
| `OVERFLOW_RATE_LIMIT_OVERRIDES_PER_HOUR` | Optional per-identity hourly bound for `POST /api/overrides`, the settlement-correction request, including its MCP `correction_open` dispatch; defaults to 5. Same derivation, keying and fallback as the export bound |

### Deployment and build inputs

These values are read while configuring a build or interpolating a Compose
file. `OVERFLOW_NEXT_DIST_DIR` also has the runtime read described above.
See [the container deployment guide](deploy/container.md) for Compose usage.

| Variable | Read site and purpose |
| --- | --- |
| `OVERFLOW_NEXT_DIST_DIR` | [next.config.ts](next.config.ts), lines 6–88: optional trimmed direct-child build output directory. When set, the configuration validates the prepared matching TypeScript config and uses the directory as Next.js `distDir`; unset uses Next.js defaults. |
| `POSTGRES_HOST_BIND` | [docker-compose.yml](docker-compose.yml), lines 9–13: host address for the published PostgreSQL port; defaults to `127.0.0.1`. |
| `POSTGRES_HOST_PORT` | [docker-compose.yml](docker-compose.yml), lines 9–13: host port for PostgreSQL; defaults to `5432`, while the container port stays `5432`. |
| `APP_HOST_BIND` | [docker-compose.yml](docker-compose.yml), lines 36–39: host address for the published app port; defaults to `127.0.0.1`. |

Use placeholders only in checked-in configuration. Never commit OAuth credentials, webhook secrets, database passwords, or encryption keys.

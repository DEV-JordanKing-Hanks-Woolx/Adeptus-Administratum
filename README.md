# Adeptus Administratum — dual-storefront site health

A read-only internal dashboard for the public Hanks Belts and Woolx storefronts. This is the production implementation of the latest Adeptus Administratum design, including Cogitator Command, the Machine Spirit Integrity gauge, grouped Registered Assets, Asset Diagnostics, category/selected URL scans, Archive Records, and the first-visit Welcome Archmagos animation. Sound effects are intentionally removed.

**This package is for Vercel, not the older Cloudflare Worker.** No demo scores or simulated storefront responses are included in the dashboard. The automated tests use controlled fixtures; the real storefront has not been verified from a deployed Vercel function yet.

## Existing deployment: enable the storefront switcher

**Before merging/deploying the multi-storefront update, run [`db/multi-storefront.sql`](db/multi-storefront.sql) in the Neon SQL Editor for your existing production database/branch.** This is an additive, transactional, repeatable migration. All existing schedules, including retained deleted definitions, are assigned to Hanks; existing run/task IDs, results and Slack delivery records are preserved. Do not create a second database or clear browser storage. No new environment variables are required.

Reload the dashboard after deploying main. The sidebar **Monitored storefront** selector switches between Hanks Belts and Woolx and remembers your selection in that browser. Existing Hanks watchlist, reports, acknowledgments and history use their old storage key. Woolx starts with only its homepage; use Registered Assets → Discover sitemap to add relevant pages. Each storefront has distinct manual data, schedules (six per store, up to 30 distinct paths), scheduled results and CSV exports. Both use the same authorized scheduler, production worker and optional Slack channel; notification text identifies the store. The shared dispatch budget still applies, so queueing work for both stores can increase completion time. Hanks-specific legacy brand phrases are unchanged; Woolx brand naming remains a manual-review check.

Verify after deployment by switching to each store, running its homepage scan, and checking the target/result URLs. Confirm your existing Hanks schedules appear unchanged and Woolx starts without schedules; optionally create and queue a paused Woolx schedule and check its Slack summary.

For a new database, execute `db/scheduled-audits.sql`, then `db/multi-storefront.sql`, then the optional `db/slack-notifications.sql`.

## 1. Add to your Git repository

Extract the ZIP into the root of a new repository (or a new branch in your dedicated dashboard repository). The root should contain `package.json`, `package-lock.json`, `vercel.json`, `public/`, `api/`, `lib/`, `scripts/`, and `test/`. Do not commit the ZIP itself, `node_modules/`, secrets, or the older Worker project in the same root.

Open that folder in VS Code. Node.js 24 is recommended; Vercel will use the version specified in `package.json`. Commit the extracted files and push your private GitHub repository.

## 2. Test locally (optional but recommended)

In VS Code's terminal, at the repository root:

```sh
npm ci
npm run build
npm run dev
```

Open **http://127.0.0.1:3000/**. The dev server uses the exact same API implementations as Vercel. It requests the storefront only when you start a scan or sitemap discovery. `npm run build` validates the dashboard and runs deterministic API fixture tests; it makes no requests to either live storefront.

To stop the server, press Ctrl+C.

## 3. Deploy to Vercel

1. In Vercel, choose to create a new project, import your GitHub repository, and grant repository access if needed.
2. Use the repository root as the **Root Directory** (no nested folder unless you deliberately placed the project there). Choose the **Other** framework preset if prompted.
3. The included `vercel.json` supplies the build and install commands, the static output directory, and the Node.js function time limits. If the import screen asks for them, use:
   - Framework: Other (no framework)
   - Install command: `npm ci`
   - Build command: `npm run build`
   - Output directory: `public`
   - Node.js version: 24.x
4. Manual audits work without credentials. To enable the new scheduler, follow the database and configuration steps below.
5. Deploy.

### Protect this internal dashboard

Do **not** treat an unprotected Vercel URL as private. The scan API can be invoked by anyone who has access to an unprotected deployment, even though it is limited to the two public storefronts. Enable **Vercel project Settings → Deployment Protection → Vercel Authentication → All Deployments** before sharing any link, including the production URL. Apply the protection as a team default before deploying if available. Authorize only the staff who should use the dashboard.

The package sets no-index and basic security headers, but those do not provide authentication. It does not contain a custom sign-in system or a shared rate limiter.

## 4. Activate Scheduled Auspex Scans (optional)

The dashboard now supports up to **six saved daily or weekly schedules** per storefront for a maximum of 30 distinct public URLs per storefront. All four source-audit areas run for each URL. The database persists schedules, queued work, result evidence and run history. Nothing starts automatically just because the branch is deployed.

### Database setup (Neon Postgres)

1. Open your already-connected Vercel project. In the Vercel dashboard, use **Storage → Create Database** or the Marketplace Neon integration. Select or create a dedicated Neon Postgres project/database, connect it to this Vercel project, and choose **Production** for its environment variables. A dedicated database avoids altering any existing application tables. Alternatively, provision a Neon database directly.
2. In the Neon console, open **SQL Editor** for that exact database/branch. Copy and execute the contents of `db/scheduled-audits.sql`, then `db/multi-storefront.sql`. The migration is idempotent and creates the separate `hanks_audit` schema, tables, indexes and functions. It does not modify Shopify or existing unrelated database tables.
3. In Vercel **Settings → Environment Variables**, ensure `DATABASE_URL` contains the Neon Postgres connection string. If connecting through the integration created it, reuse it. If only a different variable name was provided, add `DATABASE_URL` with the same value. Keep it server-side and Production-only.
4. Generate a high-entropy shared scheduler access key locally (for example `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`). Add it as `DASHBOARD_ACCESS_KEY`, **Production only**. Never commit, paste into GitHub, or prefix with `NEXT_PUBLIC_`. Treat it as a password. The scheduler API requires the key, checked on the server. Enter it in the dashboard scheduling panel. It lasts for the browser tab session; the local manual dashboard and synced result history remain browser-local.
5. Add `ENABLE_SCHEDULED_AUDITS=false` to Production. Deploy. The new private Vercel schedule (`audit-dispatch`) exists but its worker returns immediately and performs no database/storefront work while disabled, or if configuration is missing. Preview deployments cannot execute jobs. Keep Vercel Deployment Protection on the production dashboard; the access key protects shared scheduling endpoints, not the original manual scan/discovery endpoints. Use an appropriate commercial Vercel plan and review usage/billing for Vercel and Neon.
6. Navigate to **Scheduled Auspex Scans**, enter your access key, and create a *paused* test schedule containing only the homepage. This verifies database read/write and does not scan the store.
7. When ready, change `ENABLE_SCHEDULED_AUDITS` to `true` and redeploy. Vercel applies env changes to subsequent deployments. Check that **Schedules → audit-dispatch** is enabled in the project. Vercel Schedules are currently beta; use the Schedules page if it is available for your project.
8. In the dashboard select **Queue now** on the paused homepage test schedule. The worker runs about every 15 minutes (Vercel jitter and job duration vary); wait for the next dispatch or use Vercel's Run Now for `audit-dispatch`. Refresh/sync results. Confirm the heartbeat, run status, real HTTP response, and Asset Diagnostics results; unavailable scans are explicitly reported. Check Vercel function and schedule logs for failures.
9. When the test is verified, edit the schedule, select more registered URLs or page-type groups, configure a time in **America/New_York**, and enable it. Suggested baseline: homepage and key product/collection pages daily at 03:00 ET; all registered assets weekly. Schedules use fixed selected paths, not a live pointer to the browser watchlist. Edit a schedule after registering new URLs to include them. Import shared scheduled URLs on another browser using the **Import scheduled URLs** button (local watchlist capped at 30).

### Scheduling behavior and safety

- **Private dispatcher:** `api/audit-tick.js` uses Vercel's `schedule/v1beta` private trigger, not a publicly callable cron HTTP route. Each dispatch queues due schedules in SQL, advances their wall-clock occurrence with Eastern timezone/DST rules, then processes work in batches of two. One in-flight run per schedule and a five-minute database lease prevent concurrent duplicate dispatches. A worker limits its active processing window and resumes incomplete jobs at the next tick. A task whose prior two attempts were interrupted becomes unavailable; normal fetch errors are recorded as unavailable, and not continuously retried. Completed tasks are not re-scanned on recovery. After downtime, each due schedule queues at most one catch-up run; missed occurrences are not backfilled individually.
- **Time is approximate:** schedules are due at the selected time, not guaranteed to start or finish exactly then. A 15-minute dispatcher cadence plus Vercel jitter and queueing delays apply. Large audits may span multiple dispatches. DST nonexistent/ambiguous wall times use Postgres timezone conversion; choose 03:00 or later if exact wall-time consistency is important.
- **Pause/delete:** prevents future runs. Existing queued work drains. To stop all future processing (including queued work), set `ENABLE_SCHEDULED_AUDITS=false` and redeploy or disable `audit-dispatch` in Vercel; neither interrupts an already executing function. Do not delete the database to pause scans.
- **History:** keeps up to 30 completed runs per schedule for up to 90 days, plus unfinished runs; retains prior run logs even after deleting a schedule until retention removes them. Page-level results and snapshots for currently scheduled paths sync into matching registered URLs on sign-in, visiting the scheduling panel, or Refresh / sync results. Manual results and local history are not uploaded or centrally migrated. The browser's newest results win, and scheduled runs are tagged in Archive Records. Clearing browser storage removes local history but does not delete central scheduled records. Synced data remains in browser-local storage after locking the scheduler; use trusted devices.
- **Security:** all scheduled targets use the existing allowlist and bounded storefront fetches. No storefront credentials or private pages are needed. The dispatcher is private and disabled by default. The scheduler access key authenticates schedule reads/writes and manual queueing, not the static HTML, and is not enterprise SSO. Restrict the entire Vercel deployment to authorized staff. If using a shared key, rotate it if exposed and redeploy; users must enter the new key. Do not reuse a password or put production credentials in previews. Keep repository private for internal operational details if company policy requires it.
- **Cost:** idle dispatcher invocations check for due work every 15 minutes when enabled, including database access; use Vercel/Neon budget and usage monitoring. Scheduled audits are source-level only (no automatic Lighthouse, real-user metrics, full WCAG certification, ranking, or AI citation measurement).

### Troubleshooting

| Dashboard status | What to check |
| --- | --- |
| Setup required | Production `DATABASE_URL` and `DASHBOARD_ACCESS_KEY` (minimum 24 characters), then redeploy. |
| Database unavailable | Verify the Neon project and SQL migration on the correct database/branch; inspect Vercel logs. |
| Worker not verified / delayed | Ensure `ENABLE_SCHEDULED_AUDITS=true`, `audit-dispatch` is enabled, and the production deployment is running. Check schedule execution history and logs. |
| Queued / partial progress | Wait for subsequent dispatch intervals. The worker intentionally caps work per invocation. |
| Unavailable page | Review HTTP status and evidence or manually rescan the specific page; do not bypass Shopify storefront protections. |

Official references: [Vercel Schedules](https://vercel.com/docs/schedules), [private function targets](https://vercel.com/docs/schedules/handle-runs), [Neon serverless driver](https://neon.com/docs/serverless/serverless-driver), [Neon on Vercel](https://vercel.com/marketplace/neon).

## 5. Slack notifications (optional)

Receive one completion summary per background audit, including scheduled and **Queue Now** runs, in a dedicated Slack channel such as `#adeptus-administratum`. Manual browser-only scans do not post. Notifications include the schedule name, trigger, completion time in Eastern time, successful/unavailable asset counts, actual overall and category source-check scores, flagged/failed/manual review counts and up to three priority findings. Unmeasured categories are labeled as such. Only public pathnames (no query strings or raw HTML) are included. No credentials are sent or logged.

1. In your Slack workspace, create a dedicated private channel (recommended for internal audit results), e.g. `#adeptus-administratum`, or use an existing approved channel. Invite only authorized teammates.
2. Open [Slack app management](https://api.slack.com/apps). Create an app named **Adeptus Administratum** in your workspace (or use an approved existing app). Workspace admin approval may be required.
3. Under **Incoming Webhooks**, enable webhooks, click **Add New Webhook to Workspace**, select the dedicated channel and authorize. For private channels, you must already be a member. Slack provides a unique HTTPS webhook URL. See [Slack's official webhook setup guide](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/).
4. In Neon SQL Editor, run `db/slack-notifications.sql` in the **same database and branch** as `db/scheduled-audits.sql`. This idempotent migration creates a small delivery outbox table and index; it does not change existing schedules, results, or replay previously completed runs.
5. In Vercel **Settings → Environment Variables**, add `SLACK_WEBHOOK_URL` with that exact URL as a **Production-only sensitive variable**. Never share the URL or commit it. It grants permission to post messages to the authorized channel. Leave it unset to disable Slack notifications. The existing `ENABLE_SCHEDULED_AUDITS=true` setting still controls the worker. Merge/deploy the updated branch to production; preview deployments cannot notify.
6. Queue a single-page test audit via **Scheduled Auspex Scans → Queue now**. When the run finishes, check the channel for the completion message. A fast scan normally notifies in the same dispatch; a busy worker may deliver on a subsequent 15-minute tick. Delivery retries do not rescan the storefront.

To verify delivery in the Neon SQL Editor (read-only):

```sql
SELECT r.schedule_name, n.status, n.attempts, n.delivered_at, n.last_error
FROM hanks_audit.slack_notifications n
JOIN hanks_audit.runs r ON r.id = n.run_id
ORDER BY n.created_at DESC
LIMIT 20;
```

- `sent`: Slack returned successful delivery. `pending`: waiting for an eligible worker tick/retry. `failed`: a non-retryable rejection or the four-attempt limit; check the sanitized `last_error` and Vercel logs.
- On HTTP 429, Slack's Retry-After delay is respected (bounded 1 minute to 24 hours); transient connection errors and 5xx responses retry on later ticks. Other non-200 responses are not retried. Successful deliveries are not intentionally repeated. A network/worker crash between Slack accepting a message and recording delivery may result in a duplicate; webhook delivery is not exactly-once.
- The outbox insertion is atomic with audit completion. If the optional migration is absent or unavailable, the worker logs a sanitized warning and completes the audit without creating a notification. The Slack outbox is retained with the existing 30-run/90-day history. Removing the environment variable and redeploying pauses delivery; previously queued notifications may resume when re-enabled, but scans completed while disabled are not replayed. The secret is never returned to the dashboard or saved in Neon.
- The initial notification mode is **every completed background audit**. Per-schedule notification preferences, regression-only alerts and weekly digests are not included in this release.

## 6. Verify live scans after deployment

- Open the protected deployment and ensure the asset list starts without scores on a fresh browser. The welcome animation runs once per browsing tab session and is skipped on refresh.
- Start with just the homepage under Registered Assets. Watch the scan progress and look for a response with actual evidence, HTTP status, and checked timestamp.
- Click View diagnostics on the homepage. Confirm its recommendations and per-URL scan history.
- Test a product or collection, then sitemap discovery. Add a limited set of registered URLs (maximum 30).
- If troubleshooting, while signed in, open `/api/scan?path=%2F` on your deployment. A response should have an HTTP status, `checkedAt`, `checks` and `metrics`, or an explicit error. `/api/discover` returns public sitemap paths. Inspect Vercel function logs for execution errors. A storefront block, challenge or timeout is reported as unavailable; it is not treated as a successful audit.

Do not bypass storefront security controls or use this as a high-frequency crawler. Manual scans are user-initiated and sequential per browser. Automated work is disabled until the production scheduler is deliberately configured and activated.

## Project layout

```
public/index.html          Dashboard (production, without demo fixtures)
api/scan.js                GET /api/scan?path=/products/...
api/discover.js            GET /api/discover
api/schedules.js           Authenticated schedule CRUD, on-demand queue and results sync
api/audit-tick.js          Private Vercel scheduled dispatcher
lib/scheduling.js          Database query, validation, queue execution and auth
db/scheduled-audits.sql    Idempotent Neon schema and scheduling functions
db/slack-notifications.sql Optional notification outbox migration
lib/slack.js               Slack message summary, delivery and retry handling
.env.example               Server-only configuration variable names
lib/audit.js               Storefront request validation, bounded fetch, HTML parsing and checks
lib/endpoints.js           API validation and response handling
scripts/dev-server.mjs      Local development server (localhost only)
scripts/validate.mjs        Dashboard syntax and wiring validation
test/endpoints.test.mjs     Automated fixture-based tests
test/scheduling.test.mjs    Local PostgreSQL (PGlite) integration fixtures
test/slack.test.mjs         Slack fixture and delivery/retry integration tests
package.json               Node version, test/build scripts and dependency
package-lock.json          Reproducible dependency versions
vercel.json                Deployment configuration
```

## Scope, limits and data storage

- On-demand HTML-source audits for GEO, ADA/accessibility, Performance and SEO. The dashboard retains the watchlist, result evidence, category and individual scan history, triage and imported Lighthouse reports in the browser's local storage. Data is **not shared or centrally backed up** across browsers or users; export CSV before clearing site data. Each registered URL retains up to 30 score snapshots.
- The server uses an HTML5 parser (parse5) rather than the Cloudflare-specific HTMLRewriter. It counts source-backed, non-inert elements, decodes entities and avoids counting markup inside scripts/comments/templates. As a result, some source-check counts may differ slightly from the previous Worker. The existing scoring and recommendation rules remain; the browser-based preview used illustrative data and is not a measured baseline.
- Requests are restricted to HTTPS on the Hanks storefront hostnames; administrative, customer-account, checkout and mutating cart paths are rejected. Redirects are checked at each hop. No shopper cookies or private credentials are forwarded. Per-scan fetch deadline: 18 seconds; function maximum: 30 seconds. Sitemap discovery reads up to five child sitemap files within a 47-second overall deadline; function maximum: 60 seconds. HTML and XML response bodies are bounded.
- Source signals are heuristics, not a complete ADA/WCAG compliance assessment, Google ranking or AI citation measurement. Browser interaction, contrast, layout, real-user performance, actual indexing and AI visibility still require separate verification. Lighthouse JSON can be imported for measured browser lab data. No Shopify theme files are modified.
- Scheduled operations use a separate shared Neon database and a server-validated access key. Manual history, watchlists, triage and imported Lighthouse files remain local; matching scheduled results can be synced into Asset Diagnostics. No storefront write permissions are included.

## Test status

Validated on Node.js 24: dashboard JavaScript, production function exports, 11 original automated API tests, 7 scheduling/database integration tests and 8 Slack notification tests covering fixture HTML, collection classification, malformed JSON-LD, redirect safety, invalid target inputs, non-HTML responses, verification pages, stream limits, sitemap discovery, HTTP methods and timeouts. Live Slack delivery remains to be verified after the webhook and migration are configured in production; the automated Slack tests use mocked webhook responses. The existing production deployment and Neon writes were reported working before this update.

## Official Vercel references

- Node.js functions: https://vercel.com/docs/functions/runtimes/node-js
- Project configuration: https://vercel.com/docs/project-configuration/vercel-json
- Node.js versions: https://vercel.com/docs/functions/runtimes/node-js/node-js-versions
- Deployment Protection: https://vercel.com/docs/deployment-protection

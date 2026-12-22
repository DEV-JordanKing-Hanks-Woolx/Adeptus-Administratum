# Hanks Site Health — Vercel edition

A read-only internal dashboard for the public Hanks Belts storefront. This is the production implementation of the latest Adeptus Administratum design, including Cogitator Command, the Machine Spirit Integrity gauge, grouped Registered Assets, Asset Diagnostics, category/selected URL scans, Archive Records, and the first-visit Welcome Archmagos animation. Sound effects are intentionally removed.

**This package is for Vercel, not the older Cloudflare Worker.** No demo scores or simulated storefront responses are included in the dashboard. The automated tests use controlled fixtures; the real storefront has not been verified from a deployed Vercel function yet.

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

Open **http://127.0.0.1:3000/**. The dev server uses the exact same API implementations as Vercel. It requests the storefront only when you start a scan or sitemap discovery. `npm run build` validates the dashboard and runs deterministic API fixture tests; it makes no requests to Hanks.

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
4. No environment variables, Shopify API credentials, or database credentials are required for the supplied version.
5. Deploy.

### Protect this internal dashboard

Do **not** treat an unprotected Vercel URL as private. The scan API can be invoked by anyone who has access to an unprotected deployment, even though it is limited to the public Hanks storefront. Enable **Vercel project Settings → Deployment Protection → Vercel Authentication → All Deployments** before sharing any link, including the production URL. Apply the protection as a team default before deploying if available. Authorize only the staff who should use the dashboard.

The package sets no-index and basic security headers, but those do not provide authentication. It does not contain a custom sign-in system or a shared rate limiter.

## 4. Verify live scans after deployment

- Open the protected deployment and ensure the asset list starts without scores on a fresh browser. The welcome animation runs once per browsing tab session and is skipped on refresh.
- Start with just the homepage under Registered Assets. Watch the scan progress and look for a response with actual evidence, HTTP status, and checked timestamp.
- Click View diagnostics on the homepage. Confirm its recommendations and per-URL scan history.
- Test a product or collection, then sitemap discovery. Add a limited set of registered URLs (maximum 30).
- If troubleshooting, while signed in, open `/api/scan?path=%2F` on your deployment. A response should have an HTTP status, `checkedAt`, `checks` and `metrics`, or an explicit error. `/api/discover` returns public sitemap paths. Inspect Vercel function logs for execution errors. A storefront block, challenge or timeout is reported as unavailable; it is not treated as a successful audit.

Do not bypass storefront security controls or use this as a high-frequency crawler. Scans are user-initiated and sequential per browser; no automatic polling or scheduled jobs are configured.

## Project layout

```
public/index.html          Dashboard (production, without demo fixtures)
api/scan.js                GET /api/scan?path=/products/...
api/discover.js            GET /api/discover
lib/audit.js               Storefront request validation, bounded fetch, HTML parsing and checks
lib/endpoints.js           API validation and response handling
scripts/dev-server.mjs      Local development server (localhost only)
scripts/validate.mjs        Dashboard syntax and wiring validation
test/endpoints.test.mjs     Automated fixture-based tests
package.json               Node version, test/build scripts and dependency
package-lock.json          Reproducible dependency versions
vercel.json                Deployment configuration
```

## Scope, limits and data storage

- On-demand HTML-source audits for GEO, ADA/accessibility, Performance and SEO. The dashboard retains the watchlist, result evidence, category and individual scan history, triage and imported Lighthouse reports in the browser's local storage. Data is **not shared or centrally backed up** across browsers or users; export CSV before clearing site data. Each registered URL retains up to 30 score snapshots.
- The server uses an HTML5 parser (parse5) rather than the Cloudflare-specific HTMLRewriter. It counts source-backed, non-inert elements, decodes entities and avoids counting markup inside scripts/comments/templates. As a result, some source-check counts may differ slightly from the previous Worker. The existing scoring and recommendation rules remain; the browser-based preview used illustrative data and is not a measured baseline.
- Requests are restricted to HTTPS on the Hanks storefront hostnames; administrative, customer-account, checkout and mutating cart paths are rejected. Redirects are checked at each hop. No shopper cookies or private credentials are forwarded. Per-scan fetch deadline: 18 seconds; function maximum: 30 seconds. Sitemap discovery reads up to five child sitemap files within a 47-second overall deadline; function maximum: 60 seconds. HTML and XML response bodies are bounded.
- Source signals are heuristics, not a complete ADA/WCAG compliance assessment, Google ranking or AI citation measurement. Browser interaction, contrast, layout, real-user performance, actual indexing and AI visibility still require separate verification. Lighthouse JSON can be imported for measured browser lab data. No Shopify theme files are modified.
- No scheduled scans, team database, storefront write permissions, or built-in authentication are included.

## Test status

Validated on Node.js 24: dashboard JavaScript, both production function exports, and 11 automated API tests covering fixture HTML, collection classification, malformed JSON-LD, redirect safety, invalid target inputs, non-HTML responses, verification pages, stream limits, sitemap discovery, HTTP methods and timeouts. Live Hanks scans and Vercel deployment remain to be verified after import.

## Official Vercel references

- Node.js functions: https://vercel.com/docs/functions/runtimes/node-js
- Project configuration: https://vercel.com/docs/project-configuration/vercel-json
- Node.js versions: https://vercel.com/docs/functions/runtimes/node-js/node-js-versions
- Deployment Protection: https://vercel.com/docs/deployment-protection

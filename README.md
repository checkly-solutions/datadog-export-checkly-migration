# Datadog to Checkly Migration Tool

Automated migration of Datadog Synthetic monitors to Checkly. Converts API, Browser, and Multi-step tests into deployment-ready Checkly TypeScript constructs.

## Quick Start

```bash
npm install
cp .env.example .env   # Edit with your credentials
npm run migrate:all     # Reads CHECKLY_ACCOUNT_NAME from .env, outputs a self-contained project
```

The pipeline reads `CHECKLY_ACCOUNT_NAME` from `.env` (e.g. `acme`) and writes all output to `checkly-migrated/<account-name>/`, a self-contained Checkly project directory. If the variable is not set, you'll be prompted.

## Documentation

- **New here?** [`docs/getting-started.md`](docs/getting-started.md), how the tool works, what migrates, and the run + deploy runbook.
- **Run it with an AI assistant** (the fast first-line path): [`docs/using-ai-assistants.md`](docs/using-ai-assistants.md), backed by [`AGENTS.md`](AGENTS.md) and the deep runbook [`docs/ai-primer.md`](docs/ai-primer.md).
- **Something broke?** [`docs/troubleshooting.md`](docs/troubleshooting.md), symptom → cause → fix.
- **Per-type detail:** [`migration_readmes/`](migration_readmes/) (linked under [Detailed Guides](#detailed-guides) below).
- Full index: [`docs/README.md`](docs/README.md).

## Configuration

### Datadog Credentials (Required)

```bash
DD_API_KEY=your_api_key_here
DD_APP_KEY=your_app_key_here
DD_SITE=datadoghq.com  # Optional, see regions below
```

- API Key: https://app.datadoghq.com/organization-settings/api-keys
- App Key: https://app.datadoghq.com/organization-settings/application-keys

**Required App Key scopes:** `synthetics_read`, `monitors_read`, `synthetics_global_variable_read`, `synthetics_private_location_read`

### Checkly Credentials (Required)

```bash
CHECKLY_API_KEY=your_checkly_api_key
CHECKLY_ACCOUNT_ID=your_checkly_account_id
```

- API Key: https://app.checklyhq.com/settings/account/api-keys
- Account ID: https://app.checklyhq.com/settings/account/general

The API key is used both for variable import and for the Checkly CLI (`test` and `deploy` commands).

### Optional Settings

```bash
CHECKLY_ACCOUNT_NAME=acme           # Account name for output directory
DD_CHECK_STATUS=true                # Check Datadog test status and deactivate failing tests
DD_TAGS_TO_MIGRATE=env:prod,NCP     # Only export tests matching these tags (OR logic)
DD_TAGS_EXCLUDE=browsertype:*       # Remove specific tags from migrated checks (prefix:* wildcards)
DD_TAGS_EXCLUDE_ALL=true            # Remove all common Datadog system tags at once
DD_TAGS_REMAP=old_tag->new_tag      # Rename tags during migration (old->new pairs)
```

`CHECKLY_ACCOUNT_NAME` sets the output directory name. Output goes to `checkly-migrated/<account-name>/`. If not set, you'll be prompted once and the value is cached in `.account-name` for subsequent pipeline steps.

When `DD_CHECK_STATUS` is enabled, the migration pipeline queries Datadog for current monitor statuses and deactivates checks that are already failing. See [Failing Test Deactivation](#failing-test-deactivation) below.

`DD_TAGS_TO_MIGRATE` filters which tests to export from Datadog. Only tests matching at least one of the specified tags are included (OR logic, case-insensitive). When unset, all tests are exported.

See [Tag Filtering](#tag-filtering) below for details on `DD_TAGS_EXCLUDE`, `DD_TAGS_EXCLUDE_ALL`, and `DD_TAGS_REMAP`.

### Datadog Regions

| Region | DD_SITE value |
|--------|---------------|
| US1 (default) | `datadoghq.com` |
| US3 | `us3.datadoghq.com` |
| US5 | `us5.datadoghq.com` |
| EU1 | `datadoghq.eu` |
| AP1 | `ap1.datadoghq.com` |
| US1-FED | `ddog-gov.com` |

## What Gets Migrated

Datadog Synthetics ships ten source types — eight API subtypes plus Browser and Multistep. Each row below is the authoritative mapping this migrator targets.

### Datadog source types → Checkly constructs

| Datadog source type | Checkly target | Status | Notes |
|---|---|---|---|
| `subtype: http` (API test) | **ApiCheck** | ✅ Implemented | URL, method, headers, body, assertions. Datadog HTTP tests always have request options or assertions, so this always routes to ApiCheck (never to UrlMonitor). |
| `subtype: ssl` | **SslMonitor** | ✅ Implemented | Host/port, `certificate isInMoreThan N` → `sslConfig.alertDaysBeforeExpiry: N` + hard `daysUntilExpiry > N` assertion, `servername` → `sslConfig.serverName`, `accept_self_signed` → `sslConfig.skipChainValidation`. |
| `subtype: tcp` | **TcpMonitor** | ✅ Implemented | Hostname, port, `responseTime` assertion → `maxResponseTime`. |
| `subtype: dns` | **DnsMonitor** | ✅ Implemented | Host → query, dnsServer → nameServer, `recordSome is V` → `textAnswer().contains(V)`. Defaults to `recordType: 'A'`. |
| `subtype: icmp` | **IcmpMonitor** | ✅ Implemented | Host → `request.hostname`, `number_of_packets` → `request.pingCount` (capped at Checkly max 50), `packetLossPercentage lessThan N` → `maxPacketLossThreshold: N` + floor(N/2) degraded, `latency` assertions → `IcmpAssertionBuilder.latency('avg'\|'min'\|'max').lessThan(...)`. |
| `subtype: grpc` | **GrpcMonitor** | ✅ Implemented | Host/port → `request.url`/`request.port`. Method presence infers BEHAVIOR mode; `callType: 'healthcheck'` infers HEALTH mode. `method`, `message`, `metadata` carry through. `statusCode`/`responseTime`/`grpcMetadata`/`grpcProto`/`grpcHealthcheckStatus` assertions map to matching `GrpcAssertionBuilder` calls. `compressedProtoFile` emits a WARNING comment since Checkly expects inline `.proto` text. |
| `subtype: websocket` | ❌ No Checkly equivalent | Documented | Checkly does not have a WebSocket monitor construct today. Listed in the migration report with the original configuration so the customer can decide whether to recreate it manually. |
| `subtype: udp` | ❌ No Checkly equivalent | Documented | Checkly does not have a UDP monitor construct today. Same handling as WebSocket. |
| `multi` (Multistep API) | **MultiStepCheck + Playwright** | ✅ Implemented | Variable extraction may need adjustment. |
| Browser | **BrowserCheck + Playwright** | ✅ Implemented | Locators may need review. |

### Checkly constructs with no Datadog equivalent

These Checkly types will not be produced by this migrator because Datadog has no source monitor type that maps to them:

| Checkly construct | Why not produced |
|---|---|
| `UrlMonitor` | Datadog has no plain URL-only check. Every HTTP test in Datadog carries assertions / headers / body, so it always routes to `ApiCheck`. |
| `TracerouteMonitor` | Datadog has no traceroute monitor type. |
| `HeartbeatMonitor` | Datadog Synthetics has no scheduled-job heartbeat monitor type. If the customer wants a Checkly heartbeat alongside the migration, they create it directly in Checkly. |
| `PlaywrightCheck` | This is a Checkly-native construct with no Datadog source counterpart. Browser tests migrate to `BrowserCheck` (not `PlaywrightCheck`) because Datadog's Browser Tests are single-page tests, not multi-browser suites. |
| `AgenticCheck` | Checkly-native AI-driven monitor; no Datadog source counterpart. |

### Other items copied across

| Datadog | Checkly | Notes |
|---|---|---|
| Global Variables | Environment Variables | Secrets require manual value entry |
| Locations | Public + Private | Private locations must be created in Checkly first |
| Paused monitors | `activated: false` | Preserves paused state |
| Test-scoped variables | `environmentVariables` | configVariables carried to check-level env vars |
| Tags | Tags | Filterable via `DD_TAGS_EXCLUDE` / `DD_TAGS_REMAP` |

### Edge cases not migrated

- **TCP / DNS / ICMP steps inside multi-step tests**, Playwright has no equivalent for these step types. The surrounding multi-step test is skipped; standalone TCP, DNS, and ICMP (when the generator lands) synthetics are migrated separately.
- **OPTIONS HTTP method**, Not supported by Checkly's `ApiCheck`.
- **JavaScript assertions in HTTP tests**, Must be manually converted to Playwright-style assertions.
- **DNS `recordEvery matches` assertions**, Downgraded: Checkly's `textAnswer(regex)` checks "some record matches" not "every record matches". Migrated with a WARNING comment in the generated file.

### Runtime audit against Checkly's live construct list

Step 01 (`npm run export`) hits Checkly's official docs index (`/docs/llms.txt`) at startup and prints an audit line. If Checkly has shipped a construct that isn't in this migrator's known set (`src/shared/checkly-types-check.ts`), the exporter prints a `⚠` warning naming the new construct and pointing you here. The migration continues regardless — the audit is a passive signal, never a gate. Update `KNOWN_CHECKLY_TYPES` and `DATADOG_MIGRATOR_PRODUCES` in that file when you teach a new mapping.

See `checkly-migrated/<account-name>/migration-report.md` for a full breakdown of your specific migration.

## After Migration: Deploying to Checkly

After running `npm run migrate:all`, follow these steps to get your checks running in Checkly.

All commands below run from the account directory:

```bash
cd checkly-migrated/<account-name>
```

### Step 1. Review the Migration Report

```bash
cat migration-report.md
```

This tells you:
- What converted successfully vs. what was skipped (and why)
- Which checks were deactivated due to failing or missing data in Datadog
- Private locations that need to be created
- Secret variables that need values filled in
- Environment variables referenced by checks

### Step 2. Create Private Locations in Checkly (if applicable)

If your Datadog monitors use private locations, you must create them in Checkly **before testing or deploying**. The migration report lists the exact slugs and how many checks depend on each one.

1. Go to [Checkly > Settings > Private Locations](https://app.checklyhq.com/settings/private-locations)
2. Click **New Private Location**
3. Use the **exact slug** from the migration report (e.g. `niq-aks-eastus2`)
4. Deploy the [Checkly Agent](https://www.checklyhq.com/docs/private-locations/) in your infrastructure for that location

Without this, private checks cannot run. You can still deploy and test public checks independently.

### Step 3. Fill in Secret Values

Datadog doesn't expose secret values via API. The migration exports the variable names but not their values:

```bash
# Edit this file and fill in each secret value
vi variables/secrets.json
```

You'll need to get the actual values from your team, secrets manager, or vault.

### Step 4. Import Environment Variables to Checkly

This pushes all environment variables and secrets to your Checkly account:

```bash
npm run create-variables
```

This requires `CHECKLY_API_KEY` and `CHECKLY_ACCOUNT_ID` to be set in the root `.env` file. To remove imported variables later, run `npm run delete-variables`.

### Step 5. Configure Alert Channels (optional)

Edit `default_resources/alertChannels.ts` to set up notifications. By default it creates a placeholder email channel:

```bash
vi default_resources/alertChannels.ts
```

Supported channel types: Email, Slack, Webhook, Opsgenie, PagerDuty, MS Teams. See the comments in the file for examples.

### Step 6. Install Checkly CLI

The account directory uses the Checkly CLI for testing and deployment. Install it if you haven't already:

```bash
npm install -g checkly
```

Authenticate with your Checkly account:

```bash
npx checkly login
```

Or set `CHECKLY_API_KEY` and `CHECKLY_ACCOUNT_ID` as environment variables (already in your root `.env`).

### Step 7. Test (dry run)

Run checks without deploying them. This executes each check once and shows pass/fail results:

```bash
# Test public checks first (no private location setup needed)
npm run test:public

# Test private checks (requires private locations + agents running)
npm run test:private
```

Review the results. Common issues to fix:
- **Browser checks**: Locators from Datadog may not match, update selectors in the Playwright spec files under `tests/browser/`
- **Multi-step checks**: Variable extraction between steps may need adjustment, review specs under `tests/multi/`
- **Environment variables**: Missing or incorrect values, check `variables/secrets.json`

### Step 8. Deploy to Checkly

Once tests are passing (or you're ready to deploy):

```bash
# Deploy public checks
npm run deploy:public

# Deploy private checks
npm run deploy:private
```

This creates all checks, groups, and alert channel subscriptions in your Checkly account.

### Step 9. Backfill Checkly UUIDs in Migration Mapping

After deploying, run this to populate the `checkly_uuid` column in `migration-mapping.csv`:

```bash
npm run update-mapping
```

This calls the Checkly API to match deployed checks by their `migration_check_id` tag and writes the Checkly UUID back into the CSV. Useful for dashboard/monitor conversion tooling that needs the Checkly UUID.

### Step 10. Enable Check Groups

All checks deploy inside groups with `activated: false`. Nothing runs until you explicitly enable them:

1. Go to [Checkly > Groups](https://app.checklyhq.com/checks)
2. Find **"Datadog Migrated Public Checks"** and **"Datadog Migrated Private Checks"**
3. Toggle each group to **activated** when ready

This gives you a final kill switch before checks start running and generating alerts.

### Step 11. Verify and Clean Up

- Monitor checks in Checkly for a few days to confirm they're stable
- Review checks tagged `failingInDatadog` or `noDataInDatadog`: decide whether to fix, keep deactivated, or remove
- Review checks tagged `reviewMultiSelector`: these use a self-healing multi-candidate locator chain, so give each one a per-check verification pass to confirm it resolves the element the original Datadog step targeted
- Once confident, decommission the corresponding Datadog Synthetic monitors
- Rotate any API keys used during the migration

## Output Structure

```
checkly-migrated/<account-name>/
├── __checks__/
│   ├── api/{public,private}/       # ApiCheck constructs
│   ├── browser/{public,private}/   # BrowserCheck constructs
│   ├── multi/{public,private}/     # MultiStepCheck constructs
│   ├── tcp/{public,private}/       # TcpMonitor constructs (inline mode; see TCP section below)
│   ├── dns/{public,private}/       # DnsMonitor constructs (inline mode; see DNS section below)
│   ├── ssl/{public,private}/       # SslMonitor constructs (inline mode; see SSL section below)
│   └── groups/{public,private}/    # Check groups
├── tests/
│   ├── browser/{public,private}/   # Playwright specs for browser tests
│   └── multi/{public,private}/     # Playwright specs for multi-step tests
├── variables/
│   ├── env-variables.json          # Non-secret variables (with values)
│   ├── secrets.json                # Secret variables (fill in manually)
│   ├── create-variables.ts         # API script to create variables
│   └── delete-variables.ts         # API script to delete variables
├── exports/                        # Raw Datadog export data
├── default_resources/
│   └── alertChannels.ts            # Alert channel configuration
├── checkly.config.ts               # All checks config
├── checkly.private.config.ts       # Private checks config
├── checkly.public.config.ts        # Public checks config
├── update-mapping.ts               # Post-deploy script to backfill Checkly UUIDs
├── package.json                    # Account project scripts
├── migration-mapping.csv           # Datadog-to-Checkly ID/location mapping
├── migration-report.json           # Machine-readable report
└── migration-report.md             # Human-readable report
```

## Handing Off to Customers

The generated account directory (`checkly-migrated/<account-name>/`) is **self-contained**, it includes everything needed to test and deploy the migrated checks, along with its own `README.md` with step-by-step deployment instructions written for the customer.

To hand off to a customer:

1. **Copy the account directory** out of this repo:
   ```bash
   cp -r checkly-migrated/<account-name> /path/to/delivery/
   ```
2. **Initialize version control** (optional):
   ```bash
   cd /path/to/delivery/<account-name>
   git init && echo ".env" >> .gitignore && echo "node_modules/" >> .gitignore
   git add . && git commit -m "Initial Checkly project from Datadog migration"
   ```
3. **Share with the customer**, they can follow the included `README.md` to deploy without needing access to this migration tool repo.

## Pipeline Scripts

These scripts run from the **root** project directory (not the account directory):

| Script | Description |
|--------|-------------|
| `npm run migrate:all` | Run full migration pipeline |
| `npm run export` | Export all synthetics from Datadog |
| `npm run filter-multi` | Separate multi-step from single-step tests |
| `npm run migrate:api` | Convert API tests to ApiCheck (also runs `generate:tcp` and `generate:dns`) |
| `npm run generate:tcp` | Convert TCP synthetic tests (`subtype: tcp`) to TcpMonitor constructs |
| `npm run generate:dns` | Convert DNS synthetic tests (`subtype: dns`) to DnsMonitor constructs |
| `npm run generate:ssl` | Convert SSL synthetic tests (`subtype: ssl`) to SslMonitor constructs |
| `npm run migrate:multi` | Convert multi-step tests to MultiStepCheck |
| `npm run migrate:browser` | Convert browser tests to BrowserCheck |
| `npm run convert:variables` | Convert variables to Checkly format |
| `npm run generate:groups` | Generate check group constructs |
| `npm run add:defaults` | Add alert channels, groups, tags, and generate project files |
| `npm run check:status` | Check Datadog test status and deactivate failing tests |
| `npm run check:secrets` | Deactivate checks referencing secrets with empty values |
| `npm run generate:report` | Generate migration report (includes CSV mapping) |

These scripts run from the **account** directory (`checkly-migrated/<account-name>/`):

| Script | Description |
|--------|-------------|
| `npm run test:public` | Run public checks via Checkly CLI (dry run) |
| `npm run test:private` | Run private checks via Checkly CLI (dry run) |
| `npm run deploy:public` | Deploy public checks to Checkly |
| `npm run deploy:private` | Deploy private checks to Checkly |
| `npm run create-variables` | Import environment variables to Checkly |
| `npm run delete-variables` | Remove imported environment variables from Checkly |
| `npm run update-mapping` | Backfill Checkly UUIDs in migration-mapping.csv (after deploy) |

## Key Behaviors

### Check Activation

- **Check groups** are created with `activated: false`, checks won't run until you enable the group in Checkly
- **Individual checks** preserve their Datadog status: paused monitors become `activated: false`
- This means deployment is safe, nothing runs or alerts until you explicitly enable the groups

### Failing Test Deactivation

When `DD_CHECK_STATUS=true`, the migration pipeline queries Datadog for the current status of each test's monitor. Tests in `Alert` or `No Data` state are deactivated:

- The generated Checkly check is set to `activated: false`
- A `"failingInDatadog"` or `"noDataInDatadog"` tag is added for easy filtering
- A comment is added to the check file explaining the override

This prevents migrating known-broken tests as active checks, which would trigger false alerts in Checkly.

### Location Separation

Tests are separated by location type:
- Tests using **any** private location → `private/` folders
- Tests using **only** public locations → `public/` folders

This allows you to deploy and test public checks immediately while setting up private locations separately.

### Tag Filtering

Tags from Datadog are carried through to Checkly checks by default. Three env vars control tag processing during construct generation (steps 04/06/08):

- **`DD_TAGS_EXCLUDE`**, Comma-separated patterns to remove. Supports `prefix:*` wildcards.
  Example: `DD_TAGS_EXCLUDE=browsertype:*,device:*,run_type:*`
- **`DD_TAGS_EXCLUDE_ALL=true`**, Shorthand to exclude all common Datadog system tags at once (`browsertype:*`, `device:*`, `run_type:*`, `ci_execution_rule:*`, `type:*`, `resolved_ip:*`, `step_id:*`, `step_name:*`, `actual_retries:*`, `last_retry:*`). Can be combined with `DD_TAGS_EXCLUDE` for additional exclusions.
- **`DD_TAGS_REMAP`**, Comma-separated `old->new` pairs to rename tags. Uses `->` delimiter (not `:`) to avoid ambiguity with Datadog's `key:value` format.
  Example: `DD_TAGS_REMAP=check_status:alert->status:alert`

Pipeline-generated tags (`requiresClientCertificate`, `datadogBasicAuthWeb`, `migration_check_id:*`, `reviewMultiSelector`) are added **after** filtering and are never removed by user filters.

### TCP Monitors

Datadog TCP synthetic tests (`subtype: tcp`) migrate to Checkly's `TcpMonitor` construct. The conversion is 1:1:

| Datadog | Checkly |
|---|---|
| `config.request.host` | `request.hostname` |
| `config.request.port` | `request.port` |
| `config.assertions[responseTime lessThan T]` | `maxResponseTime: T` (and `degradedResponseTime: floor(T * 0.8)`) |
| `options.tick_every` | `frequency` |
| `options.retry` | `RetryStrategyBuilder.linearStrategy({...})` |
| `options.monitor_priority` | `priority:P<n>` tag |
| `status === 'live'` | `activated: true` |

TCP files are generated by step 04b (`npm run generate:tcp`), which runs automatically as part of `npm run migrate:api`.

**Output mode is configurable via `CHECKLY_TCP_PROJECT_NAME`:**

- **Unset (default)**, TCP files go into the main migration project at `<account>/__checks__/tcp/{public,private}/`. They deploy as part of the same Checkly project as the API, browser, and multi-step checks.
- **Set to a slug** (e.g. `CHECKLY_TCP_PROJECT_NAME=acme-tcp`), TCP files are written to a **separate, fully self-contained Checkly project** at `checkly-migrated/acme-tcp/` with its own `checkly.config.ts`, `package.json`, `README.md`, `default_resources/alertChannels.ts`, `variables/`, `update-mapping.ts`, and a TCP-only `migration-mapping.csv`. Use this when you want to deploy TCP monitors as an isolated Checkly project (different `logicalId`, separate from the main migration). Deploying the standalone project will not touch the main project's checks.

```bash
# Default: inline mode
CHECKLY_ACCOUNT_NAME=acme npm run generate:tcp

# Standalone mode: writes checkly-migrated/acme-tcp/ as a separate project
CHECKLY_ACCOUNT_NAME=acme CHECKLY_TCP_PROJECT_NAME=acme-tcp npm run generate:tcp
```

Note: multi-step tests that contain a TCP step (`subtype: tcp` inside a step) are not migrated to TcpMonitor, TcpMonitor is a single-host/port construct, not a sequence. Those multi-step tests are still skipped at step 05/06.

### DNS Monitors

Datadog DNS synthetic tests (`subtype: dns`) migrate to Checkly's `DnsMonitor` construct. Conversion is 1:1 for the request shape and most assertions:

| Datadog | Checkly |
|---|---|
| `config.request.host` | `request.query` |
| `config.request.dnsServer` (if set & non-empty) | `request.nameServer` |
| (defaulted) | `request.recordType: 'A'` |
| `config.assertions[responseTime lessThan T]` | `maxResponseTime: T` (and `degradedResponseTime: floor(T * 0.8)`) |
| `config.assertions[recordSome is V]` | `DnsAssertionBuilder.textAnswer().contains(V)` |
| `config.assertions[recordEvery matches P]` | `DnsAssertionBuilder.textAnswer(<regex>).notEquals('')` (**downgrade**, see below) |
| `options.tick_every` | `frequency` |
| `options.retry` | `RetryStrategyBuilder.linearStrategy({...})` |
| `options.monitor_priority` | `priority:P<n>` tag |
| `status === 'live'` | `activated: true` |

DNS files are generated by step 04c (`npm run generate:dns`), which runs automatically as part of `npm run migrate:api`.

**Inline vs standalone modes** mirror the TCP behavior, set `CHECKLY_DNS_PROJECT_NAME=<slug>` to split DNS into a separate Checkly project at `checkly-migrated/<slug>/`.

```bash
# Default: inline mode
CHECKLY_ACCOUNT_NAME=acme npm run generate:dns

# Standalone mode
CHECKLY_ACCOUNT_NAME=acme CHECKLY_DNS_PROJECT_NAME=acme-dns npm run generate:dns
```

**Caveats:**

- **`recordEvery matches` is downgraded.** Datadog's "every record matches pattern" semantic has no Checkly equivalent. The closest is `textAnswer(regex).notEquals('')` which only checks that **some** record matches. The generated `.check.ts` includes a WARNING comment so you can tighten the assertion by hand if "every record" is a hard requirement.
- **Only `A` records are migrated.** All observed Datadog DNS tests use the default A record type. If your tests query AAAA/MX/TXT/etc., the generated file will need the `recordType` field updated by hand.
- **`config.request.timeout` is dropped.** `DnsMonitor` has no request-level timeout; the `maxResponseTime` property is the effective deadline. The generated file includes a NOTE comment when the source test had a timeout set.
- **DNS steps inside multi-step tests are not migrated.** Same reasoning as TCP, `DnsMonitor` is a single-query construct.

### SSL Monitors

Datadog SSL synthetic tests (`subtype: ssl`) migrate to Checkly's `SslMonitor` construct, a purpose-built TLS certificate monitor that opens a handshake, inspects the cert, and runs expiry / chain / security-baseline checks.

| Datadog | Checkly |
|---|---|
| `config.request.host` | `request.hostname` |
| `config.request.port` (default 443) | `request.port` |
| `config.request.servername` | `sslConfig.serverName` |
| `config.assertions[certificate isInMoreThan N]` | `sslConfig.alertDaysBeforeExpiry: N` **and** `SslAssertionBuilder.certificate('daysUntilExpiry').greaterThan(N)` |
| `config.assertions[responseTime lessThan T]` | `maxResponseTime: T` (and `degradedResponseTime: floor(T * 0.8)`) |
| `options.accept_self_signed === true` | `sslConfig.skipChainValidation: true` (expiry + baseline still run) |
| `options.tick_every` | `frequency` |
| `options.retry` | `RetryStrategyBuilder.linearStrategy({...})` |
| `options.monitor_priority` | `priority:P<n>` tag |
| `status === 'live'` | `activated: true` |

SSL files are generated by step 04d (`npm run generate:ssl`), which runs automatically as part of `npm run migrate:api`.

**Inline vs standalone modes** mirror the TCP/DNS behavior. Set `CHECKLY_SSL_PROJECT_NAME=<slug>` to split SSL into a separate Checkly project at `checkly-migrated/<slug>/`.

```bash
# Default: inline mode
CHECKLY_ACCOUNT_NAME=acme npm run generate:ssl

# Standalone mode
CHECKLY_ACCOUNT_NAME=acme CHECKLY_SSL_PROJECT_NAME=acme-ssl npm run generate:ssl
```

**Caveats:**

- **`accept_self_signed` maps to `skipChainValidation`.** Datadog's "accept self-signed" option disables chain validation only. Checkly's `skipChainValidation: true` has the same effect: the cert chain is not verified, but expiry and the security baseline still run. If the source test relied on chain validation being off *and* expiry monitoring being off, the migrated check will still flag expiring certs — this is usually what you want.
- **Only the certificate-expiry assertion is migrated.** Other Datadog SSL assertions (`tlsVersion`, `isServerName`, protocol-level checks) are not emitted. Checkly's `SslMonitor` can express most of these via `sslConfig.securityBaseline` and `SslAssertionBuilder.connection(...)`; add them by hand after reviewing the generated file.
- **Minimum Checkly CLI version 8.15.0.** `SslMonitor` was introduced then; the generated project's `package.json` pins `checkly: ^8.15.0`.

### Migration Traceability

Every generated check includes a `migration_check_id:<datadog_public_id>` tag (e.g., `migration_check_id:cpt-vgi-fiz`). This provides a traceable link between Datadog and Checkly checks, visible in Prometheus metrics and the Checkly UI.

### Client Certificate Detection

Tests with mTLS client certificates (`config.request.certificate`) are detected during conversion:
- The check is tagged `requiresClientCertificate` and set to `activated: false`
- A WARNING comment is added to the generated `.check.ts` file listing the key and cert filenames
- The migration report lists all affected checks with required certificate files and an action item

### CSV Mapping

Step 12 generates `migration-mapping.csv` alongside the migration reports. Columns:

```
datadog_public_id, datadog_name, checkly_logical_id, checkly_uuid, check_type, location_type, dd_locations, checkly_locations, filename
```

The `checkly_uuid` column is `FILL_AFTER_DEPLOY` until you run `npm run update-mapping` from the account directory after deploying checks.

### Re-running for a Different Account

Change the `CHECKLY_ACCOUNT_NAME` value in `.env` (or delete the `.account-name` cache file) and run `npm run migrate:all` again. Each account gets its own directory under `checkly-migrated/`.

## Detailed Guides

- [API Check Migration](migration_readmes/migration_api.md)
- [TCP Monitor Migration](migration_readmes/migration_tcp.md)
- [DNS Monitor Migration](migration_readmes/migration_dns.md)
- [SSL Monitor Migration](migration_readmes/migration_ssl.md)
- [ICMP Monitor Migration](migration_readmes/migration_icmp.md)
- [gRPC Monitor Migration](migration_readmes/migration_grpc.md)
- [Multi-Step Check Migration](migration_readmes/migration_multi.md)
- [Browser Check Migration](migration_readmes/migration_browser.md)
- [Environment Variables](migration_readmes/migration_env.md)
- [Unsupported Types and Gaps](migration_readmes/migration_unsupported.md) — the authoritative "what this migrator does not produce, and why" doc

## Security Notes

- Never commit `.env` to version control
- `checkly-migrated/` is gitignored
- Secret values are not exported from Datadog, fill in manually
- Rotate API keys after migration is complete

## License

MIT

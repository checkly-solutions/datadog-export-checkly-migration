# SSL Monitor Migration

Migrate Datadog SSL synthetic tests (`subtype: ssl`) to Checkly `SslMonitor` constructs.

## Quick Start

```bash
# 1. Export from Datadog (if not done)
npm run export

# 2. Generate SSL monitor constructs
npm run generate:ssl
```

`npm run migrate:api` runs `generate:ssl` automatically (after `convert:api`, `generate:tcp`, and `generate:dns`). You only need the standalone command when re-generating SSL after editing the source export or switching output modes.

## Migration Workflow

```
┌─────────────────┐     ┌───────────────────┐     ┌─────────────────────┐
│  Datadog API    │     │  Filter           │     │  Checkly CLI        │
│  Export (JSON)  │ ──► │  subtype: 'ssl'   │ ──► │  SslMonitor         │
│                 │     │                   │     │  constructs (.ts)   │
└─────────────────┘     └───────────────────┘     └─────────────────────┘
   npm run export        (in step 04d)             npm run generate:ssl
```

SSL tests live in the raw export file `exports/api-tests.json` alongside HTTP/TCP/DNS API tests. Step 04d filters them by `subtype === 'ssl'` and routes them to a dedicated generator. Step 02 (`convert:api`) is aware of this and does **not** count them as "skipped non-HTTP" tests.

## Step-by-Step

### Step 1: Export from Datadog

```bash
npm run export
```

Creates `checkly-migrated/<account-name>/exports/api-tests.json`, which contains all API synthetic subtypes (HTTP, TCP, DNS, SSL, etc.). SSL tests are identified by `subtype: 'ssl'`.

### Step 2: Generate SslMonitor Constructs

```bash
npm run generate:ssl
```

Output goes to `checkly-migrated/<account-name>/__checks__/ssl/{public,private}/` (inline mode) or `checkly-migrated/<slug>/__checks__/ssl/...` (standalone mode).

## Field Mapping

| Datadog field | Checkly field | Notes |
|---|---|---|
| `config.request.host` | `request.hostname` | Hostname only (no scheme / path) |
| `config.request.port` | `request.port` | Defaults to `443` when missing |
| `config.request.servername` | `sslConfig.serverName` | SNI name; defaults to `hostname` |
| `config.assertions[{type: certificate, operator: isInMoreThan, target: N}]` | `sslConfig.alertDaysBeforeExpiry: N` **and** `SslAssertionBuilder.certificate('daysUntilExpiry').greaterThan(N)` | Soft alert + hard failure threshold |
| `config.assertions[{type: responseTime, operator: lessThan, target: T}]` | `maxResponseTime: T` + `degradedResponseTime: floor(T * 0.8)` | Handshake deadline |
| `options.accept_self_signed` (`true`) | `sslConfig.skipChainValidation: true` | Expiry + baseline still run |
| `options.tick_every` | `frequency` | Converted via `convertFrequency()` |
| `options.retry` | `RetryStrategyBuilder.linearStrategy({...})` | `interval` ms → `baseBackoffSeconds` |
| `options.monitor_priority` | `priority:P<n>` tag | 1-5 → `P1`-`P5` |
| `status === 'live'` | `activated: true` | Paused tests → `activated: false` |
| `locations` / `privateLocations` | `locations` / `privateLocations` | Same split as TCP/DNS |

## Output Modes

### Inline (default)

SSL files go into the main migration project at `<account>/__checks__/ssl/{public,private}/`. They deploy as part of the same Checkly project as the API, browser, multi-step, TCP, and DNS checks.

```bash
CHECKLY_ACCOUNT_NAME=acme npm run generate:ssl
```

### Standalone project

Set `CHECKLY_SSL_PROJECT_NAME=<slug>` to write a **separate, fully self-contained** Checkly project at `checkly-migrated/<slug>/`:

```bash
CHECKLY_ACCOUNT_NAME=acme CHECKLY_SSL_PROJECT_NAME=acme-ssl npm run generate:ssl
```

The standalone project has its own `checkly.config.ts`, `package.json`, `README.md`, `default_resources/alertChannels.ts`, `variables/`, `update-mapping.ts`, and an SSL-only `migration-mapping.csv`. Use this when you want to deploy SSL monitors as an isolated Checkly project (different `logicalId`, separate from the main migration). Deploying the standalone project will not touch the main project's checks.

## Caveats

- **`accept_self_signed` maps to `skipChainValidation`.** Datadog's "accept self-signed" option disables chain validation only. Checkly's `skipChainValidation: true` has the same effect: the certificate chain is not verified, but expiry and the security baseline still run. If the source test relied on the cert being *un*-validated against expiry too, you'll need to tune `sslConfig.alertDaysBeforeExpiry` or remove the expiry assertion by hand.

- **Only the certificate-expiry assertion is migrated.** Other Datadog SSL assertions (`tlsVersion`, `isServerName`, protocol-level checks) are not emitted. Checkly's `SslMonitor` can express most of these via `sslConfig.securityBaseline` and `SslAssertionBuilder.connection(...)` — add them by hand after reviewing the generated file. See the [SslMonitor construct docs](https://www.checklyhq.com/docs/constructs/ssl-monitor/) for the full list of supported assertions.

- **SSL steps inside multi-step tests are not migrated.** `SslMonitor` is a single-host construct, not a sequence. A multi-step test containing an `ssl` step (`subtype: ssl` inside a step) is skipped at step 05/06; the surrounding test is not migrated. Standalone SSL tests are migrated here regardless.

- **Minimum Checkly CLI version 8.15.0.** `SslMonitor` was introduced then; the generated project's `package.json` pins `checkly: ^8.15.0`.

- **Datadog's `check_certificate_revocation` is dropped.** Checkly's SslMonitor security baseline does not expose a dedicated revocation check. The closest signal is `connection('ocspStatus')`, which you can add by hand if the source test required revocation checking.

## Example

A Datadog SSL test like:

```json
{
  "public_id": "syn-ssl-abc",
  "name": "payments.example.com cert",
  "type": "api",
  "subtype": "ssl",
  "status": "live",
  "config": {
    "request": { "host": "payments.example.com", "port": 443 },
    "assertions": [
      { "type": "certificate", "operator": "isInMoreThan", "target": 30 },
      { "type": "responseTime", "operator": "lessThan", "target": 3000 }
    ]
  },
  "options": { "tick_every": 300 },
  "locations": ["aws:us-east-1", "aws:eu-west-1"]
}
```

becomes:

```ts
import {
  SslMonitor,
  SslAssertionBuilder,
  Frequency,
  RetryStrategyBuilder,
} from "checkly/constructs";

new SslMonitor("ssl-payments-example-com-cert-syn-ssl-abc", {
  name: "payments.example.com cert",
  tags: ["migration_check_id:syn-ssl-abc"],
  request: {
    hostname: "payments.example.com",
    port: 443,
  },
  sslConfig: {
    alertDaysBeforeExpiry: 30,
  },
  assertions: [
    SslAssertionBuilder.certificate('daysUntilExpiry').greaterThan(30),
  ],
  frequency: Frequency.EVERY_5M,
  locations: ["us-east-1","eu-west-1"],
  degradedResponseTime: 2400,
  maxResponseTime: 3000,
  activated: true,
  muted: false,
  retryStrategy: RetryStrategyBuilder.noRetries(),
});
```

## Resources

- [Checkly SSL Monitor overview](https://www.checklyhq.com/docs/detect/uptime-monitoring/ssl-monitors/overview/)
- [SslMonitor construct reference](https://www.checklyhq.com/docs/constructs/ssl-monitor/)
- [Datadog SSL test docs](https://docs.datadoghq.com/synthetics/api_tests/ssl_tests/)


## See also

For the authoritative list of Datadog source types this migrator does not handle (WebSocket, UDP, ICMP, gRPC) and Checkly constructs with no Datadog source counterpart (UrlMonitor, TracerouteMonitor, HeartbeatMonitor, PlaywrightCheck, AgenticCheck), see [migration_unsupported.md](migration_unsupported.md).

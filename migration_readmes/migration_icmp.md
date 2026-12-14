# ICMP Monitor Migration

Migrate Datadog ICMP synthetic tests (`subtype: icmp`) to Checkly `IcmpMonitor` constructs.

## Quick Start

```bash
# 1. Export from Datadog (if not done)
npm run export

# 2. Generate ICMP monitor constructs
npm run generate:icmp
```

`npm run migrate:api` runs `generate:icmp` automatically (after `convert:api`, `generate:tcp`, `generate:dns`, `generate:ssl`). You only need the standalone command when re-generating ICMP after editing the source export or switching output modes.

## Migration Workflow

```
┌─────────────────┐     ┌───────────────────┐     ┌─────────────────────┐
│  Datadog API    │     │  Filter           │     │  Checkly CLI        │
│  Export (JSON)  │ ──► │  subtype: 'icmp'  │ ──► │  IcmpMonitor        │
│                 │     │                   │     │  constructs (.ts)   │
└─────────────────┘     └───────────────────┘     └─────────────────────┘
   npm run export        (in step 04e)             npm run generate:icmp
```

ICMP tests live in the raw export file `exports/api-tests.json` alongside HTTP/TCP/DNS/SSL API tests. Step 04e filters them by `subtype === 'icmp'` and routes them to a dedicated generator. Step 02 (`convert:api`) is aware of this and does **not** count them as "skipped non-HTTP" tests.

## Field Mapping

| Datadog field | Checkly field | Notes |
|---|---|---|
| `config.request.host` | `request.hostname` | Domain name or IP address |
| `options.number_of_packets` | `request.pingCount` | Datadog caps at 10, Checkly at 50. Capped at Checkly's max if the source exceeds it. Omitted when the source test has no explicit value — Checkly defaults to 10. |
| `config.assertions[{type: packetLossPercentage, operator: lessThan, target: N}]` | `maxPacketLossThreshold: N` **and** `degradedPacketLossThreshold: floor(N/2)` | Degraded defaults to half the failure threshold (warning before alert). |
| `config.assertions[{type: latency, property: 'avg'\|'min'\|'max', operator: lessThan, target: T}]` | `IcmpAssertionBuilder.latency(property).lessThan(T)` | One assertion emitted per matching DD assertion. `stdDev` is accepted too if a source test uses it. |
| `options.tick_every` | `frequency` | Converted via `convertFrequency()` |
| `options.retry` | `RetryStrategyBuilder.linearStrategy({...})` | `interval` ms → `baseBackoffSeconds` |
| `options.monitor_priority` | `priority:P<n>` tag | 1-5 → `P1`-`P5` |
| `status === 'live'` | `activated: true` | Paused tests → `activated: false` |
| `locations` / `privateLocations` | `locations` / `privateLocations` | Same split as the other 04* generators |

## Output Modes

### Inline (default)

ICMP files go into the main migration project at `<account>/__checks__/icmp/{public,private}/`. They deploy as part of the same Checkly project as the API, browser, multi-step, TCP, DNS, and SSL checks.

```bash
CHECKLY_ACCOUNT_NAME=acme npm run generate:icmp
```

### Standalone project

Set `CHECKLY_ICMP_PROJECT_NAME=<slug>` to write a **separate, fully self-contained** Checkly project at `checkly-migrated/<slug>/`:

```bash
CHECKLY_ACCOUNT_NAME=acme CHECKLY_ICMP_PROJECT_NAME=acme-icmp npm run generate:icmp
```

The standalone project has its own `checkly.config.ts`, `package.json`, `README.md`, `default_resources/alertChannels.ts`, `variables/`, `update-mapping.ts`, and an ICMP-only `migration-mapping.csv`.

## Caveats

- **`packetsReceived` and `networkHop` assertions are not migrated.** Datadog has these; Checkly's `IcmpAssertionBuilder.jsonResponse('$.packetsReceived')` can express the first one but we don't emit it automatically because it duplicates `maxPacketLossThreshold`. Add it by hand if the source test relied on an exact packets-received count.
- **`receivedMessage` assertions are dropped.** Datadog's ICMP tests can assert on the response payload; Checkly's ICMP monitor doesn't surface a comparable field. Add a NOTE comment in the generated file by hand if the source test needed it.
- **IPv6 defaults to IPv4.** Datadog ICMP tests do not carry an explicit IP family. If the target is IPv6-only, edit `request.ipFamily: 'IPv6'` by hand.
- **Minimum Checkly CLI version 8.15.0.** `IcmpMonitor` requires 8.x — the generated project's `package.json` already pins `checkly: ^8.15.0`.

## Example

A Datadog ICMP test like:

```json
{
  "public_id": "syn-icmp-abc",
  "name": "edge gateway ping",
  "type": "api",
  "subtype": "icmp",
  "status": "live",
  "config": {
    "request": { "host": "198.51.100.42" },
    "assertions": [
      { "type": "packetLossPercentage", "operator": "lessThan", "target": 20 },
      { "type": "latency", "operator": "lessThan", "property": "avg", "target": 100 }
    ]
  },
  "options": { "tick_every": 300, "number_of_packets": 4 },
  "locations": ["aws:us-east-1"]
}
```

becomes:

```ts
import {
  IcmpMonitor,
  IcmpAssertionBuilder,
  Frequency,
  RetryStrategyBuilder,
} from "checkly/constructs";

new IcmpMonitor("icmp-edge-gateway-ping-syn-icmp-abc", {
  name: "edge gateway ping",
  tags: ["migration_check_id:syn-icmp-abc"],
  request: {
    hostname: "198.51.100.42",
    pingCount: 4,
    assertions: [
      IcmpAssertionBuilder.latency('avg').lessThan(100),
    ],
  },
  frequency: Frequency.EVERY_5M,
  locations: ["us-east-1"],
  degradedPacketLossThreshold: 10,
  maxPacketLossThreshold: 20,
  activated: true,
  muted: false,
  retryStrategy: RetryStrategyBuilder.noRetries(),
});
```

## Resources

- [Checkly ICMP Monitor docs](https://www.checklyhq.com/docs/constructs/icmp-monitor/)
- [Datadog ICMP test docs](https://docs.datadoghq.com/synthetics/api_tests/icmp_tests/)


## See also

For the authoritative list of Datadog source types this migrator does not handle (WebSocket, UDP, gRPC planned) and Checkly constructs with no Datadog source counterpart (UrlMonitor, TracerouteMonitor, HeartbeatMonitor, PlaywrightCheck, AgenticCheck), see [migration_unsupported.md](migration_unsupported.md).

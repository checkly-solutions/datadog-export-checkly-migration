# Unsupported Datadog Source Types and Unavailable Checkly Constructs

This page is the authoritative list of what this migrator does **not** produce and why. It covers two separate cases: Datadog source types with no Checkly equivalent, and Checkly constructs with no Datadog source counterpart. Linked from every per-type migration guide so the picture is consistent wherever you enter the docs.

## Datadog source types this migrator does not migrate

### `subtype: websocket` — no Checkly equivalent

Datadog's WebSocket API test opens a WebSocket connection, sends a message, and asserts on the response. Checkly does not have a WebSocket monitor construct today. The source test is listed in `migration-report.md` with its original URL, send/receive payloads, and assertions preserved so the customer can decide whether to recreate it manually or drop coverage.

**If you need this:** no roadmap item today. Open an issue in the main Checkly product repo if your account depends on it.

### `subtype: udp` — no Checkly equivalent

Datadog's UDP API test sends a UDP packet and waits for a response. Checkly's TCP / ICMP / DNS monitors cover the common uses of UDP for everything except raw UDP echo and custom protocol probes. Same handling as WebSocket: listed in the migration report with the original configuration preserved.

**If you need this:** no roadmap item today.

### `subtype: icmp` — planned, not yet implemented

Checkly has `IcmpMonitor`. The Datadog → IcmpMonitor generator is planned but not yet shipped. ICMP tests currently land in the skipped bucket of the migration report. The mapping when the generator lands:

| Datadog | Checkly |
|---|---|
| `config.request.host` | `request.hostname` |
| `options.number_of_packets` | `request.numberOfPackets` |
| `responseTime lessThan T` | `maxResponseTime: T` |
| `packetLossPercentage lessThan P` | `maxPacketLossPercentage: P` |

### `subtype: grpc` — planned, not yet implemented

Checkly has `GrpcMonitor`. Same deal as ICMP: generator is on the roadmap, not shipped. The service / method / metadata / request body fields all map 1:1.

## Checkly constructs this migrator never produces

These Checkly types have no Datadog source counterpart, so there is nothing to translate from. Listed here so an operator reviewing the delivery can confirm the gaps are intentional, not oversights.

| Checkly construct | Why not produced |
|---|---|
| `UrlMonitor` | Datadog has no plain URL-only check. Every HTTP test in Datadog carries assertions / headers / body, so it always routes to `ApiCheck`. |
| `TracerouteMonitor` | Datadog has no traceroute monitor type. |
| `HeartbeatMonitor` | Datadog Synthetics has no scheduled-job heartbeat monitor type. If the customer wants a Checkly heartbeat alongside the migration, they create it directly in Checkly. |
| `PlaywrightCheck` | This is a Checkly-native construct for multi-browser Playwright suites. Datadog Browser Tests are single-page tests, so they migrate to `BrowserCheck` instead. |
| `AgenticCheck` | Checkly-native AI-driven monitor. No Datadog source counterpart. |

## Keeping this list honest

Step 01 (`npm run export`) hits Checkly's official docs index (`/docs/llms.txt`) at startup and prints an audit line. If Checkly ships a construct that isn't in the migrator's known set (`src/shared/checkly-types-check.ts`), the exporter prints a `⚠` warning naming the new construct. When that happens:

1. Add the new type to `KNOWN_CHECKLY_TYPES`.
2. Decide whether any Datadog subtype should map to it. If yes, add the mapping to this page and open an issue to build the generator. If no, add a row to the "no Datadog source counterpart" table above with the reason.

The audit never blocks a migration — it's a passive signal to keep this document in sync with Checkly's actual construct surface.

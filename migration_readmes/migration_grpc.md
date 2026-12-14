# gRPC Monitor Migration

Migrate Datadog gRPC synthetic tests (`subtype: grpc`) to Checkly `GrpcMonitor` constructs.

## Quick Start

```bash
# 1. Export from Datadog (if not done)
npm run export

# 2. Generate gRPC monitor constructs
npm run generate:grpc
```

`npm run migrate:api` runs `generate:grpc` automatically after the other 04* generators. You only need the standalone command when re-generating gRPC after editing the source export.

## Mode inference

Checkly's `GrpcMonitor` operates in one of two modes:

- **BEHAVIOR** — issues a unary call and asserts on the response. Needs `method`, optional `message`.
- **HEALTH** — probes the server's `grpc.health.v1.Health/Check` endpoint. Optional `service` (empty = overall server health).

The generator picks the mode based on the Datadog test shape:

| Source | Resulting mode |
|---|---|
| `config.request.callType === 'healthcheck'` | `HEALTH` |
| `config.request.method` is set | `BEHAVIOR` |
| Neither is set | `HEALTH` (service-only check, or empty = overall health) |

## Field Mapping

| Datadog field | Checkly field | Notes |
|---|---|---|
| `config.request.host` | `request.url` | Hostname or IP only, no scheme or port |
| `config.request.port` | `request.port` | Required |
| `config.request.service` (HEALTH) | `grpcConfig.service` | Service name to probe; empty = overall health |
| `config.request.method` (BEHAVIOR) | `grpcConfig.method` | `package.Service/Method` |
| `config.request.message` (BEHAVIOR) | `grpcConfig.message` | JSON request payload carried through verbatim |
| `config.request.metadata` | `grpcConfig.metadata` | Object → array of `{ key, value }` pairs |
| `config.assertions[{type: statusCode, operator: is, target: N}]` | `GrpcAssertionBuilder.statusCode().equals(N)` | gRPC status code (0 = OK, 14 = UNAVAILABLE, …) |
| `config.assertions[{type: responseTime, operator: lessThan, target: T}]` | `maxResponseTime: T` + `degradedResponseTime: floor(T * 0.8)` | Capped at Checkly max of 180,000 ms |
| `config.assertions[{type: grpcMetadata, property: X, operator, target}]` | `GrpcAssertionBuilder.responseMetadata(X).<op>(target)` | Response header check |
| `config.assertions[{type: grpcProto, property?: X, operator, target}]` | `GrpcAssertionBuilder.responseMessage(X).<op>(target)` | Response message check |
| `config.assertions[{type: grpcHealthcheckStatus, operator: is, target: N}]` | `GrpcAssertionBuilder.healthCheckStatus().equals(N)` (HEALTH only) | 0 = UNKNOWN, 1 = SERVING, 2 = NOT_SERVING, 3 = SERVICE_UNKNOWN |
| `options.tick_every` | `frequency` | |
| `options.retry` | `RetryStrategyBuilder.linearStrategy({...})` | |
| `options.monitor_priority` | `priority:P<n>` tag | |
| `status === 'live'` | `activated: true` | |

## Output Modes

### Inline (default)

gRPC files go into the main migration project at `<account>/__checks__/grpc/{public,private}/`.

### Standalone project

Set `CHECKLY_GRPC_PROJECT_NAME=<slug>` to write a separate Checkly project at `checkly-migrated/<slug>/`:

```bash
CHECKLY_ACCOUNT_NAME=acme CHECKLY_GRPC_PROJECT_NAME=acme-grpc npm run generate:grpc
```

## Caveats

- **`compressedProtoFile` is not inlined.** Datadog ships the `.proto` file as a base64-compressed blob. Checkly's `GrpcMonitor` expects `grpcConfig.protoContent` as inline `.proto` text. The generator emits a `WARNING` comment so you can paste the text in by hand and set `serviceDefinition: 'PROTO_FILE'`. When no `compressedProtoFile` is present, the generator defaults to `serviceDefinition: 'REFLECTION'`, which works against any server with the gRPC Reflection service enabled.
- **FlatBuffers encoding is not auto-detected.** The generator always emits `encoding: 'PROTOBUF'` implicitly (Checkly's default). If the source test uses FlatBuffers, edit `grpcConfig.encoding: 'FLATBUFFERS'` and provide `bfbsContent` by hand.
- **TLS is on by default.** The generator always emits `grpcConfig.tls: true`. Set it to `false` by hand for plaintext endpoints.
- **Minimum Checkly CLI version 8.15.0.** `GrpcMonitor` is a v8 construct.

## Example

A Datadog BEHAVIOR-mode gRPC test like:

```json
{
  "public_id": "syn-grpc-abc",
  "name": "orders get",
  "type": "api",
  "subtype": "grpc",
  "status": "live",
  "config": {
    "request": {
      "host": "orders.example.com",
      "port": 443,
      "method": "orders.OrderService/GetOrder",
      "message": "{\"orderId\":\"probe-001\"}",
      "metadata": { "authorization": "Bearer example-token" }
    },
    "assertions": [
      { "type": "statusCode", "operator": "is", "target": 0 },
      { "type": "responseTime", "operator": "lessThan", "target": 1000 }
    ]
  },
  "options": { "tick_every": 300 },
  "locations": ["aws:us-east-1"]
}
```

becomes:

```ts
import {
  GrpcMonitor,
  GrpcAssertionBuilder,
  Frequency,
  RetryStrategyBuilder,
} from "checkly/constructs";

new GrpcMonitor("grpc-orders-get-syn-grpc-abc", {
  name: "orders get",
  tags: ["migration_check_id:syn-grpc-abc"],
  request: {
    url: "orders.example.com",
    port: 443,
    grpcConfig: {
      mode: 'BEHAVIOR',
      tls: true,
      method: "orders.OrderService/GetOrder",
      serviceDefinition: 'REFLECTION',
      message: "{\"orderId\":\"probe-001\"}",
      metadata: [
        { key: "authorization", value: "Bearer example-token" },
      ],
    },
    assertions: [
      GrpcAssertionBuilder.statusCode().equals(0),
    ],
  },
  frequency: Frequency.EVERY_5M,
  locations: ["us-east-1"],
  degradedResponseTime: 800,
  maxResponseTime: 1000,
  activated: true,
  muted: false,
  retryStrategy: RetryStrategyBuilder.noRetries(),
});
```

## Resources

- [Checkly gRPC Monitor docs](https://www.checklyhq.com/docs/constructs/grpc-monitor/)
- [Datadog gRPC test docs](https://docs.datadoghq.com/synthetics/api_tests/grpc_tests/)


## See also

For the authoritative list of Datadog source types this migrator does not handle (WebSocket, UDP) and Checkly constructs with no Datadog source counterpart (UrlMonitor, TracerouteMonitor, HeartbeatMonitor, PlaywrightCheck, AgenticCheck), see [migration_unsupported.md](migration_unsupported.md).

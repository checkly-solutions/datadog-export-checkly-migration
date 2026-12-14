/**
 * Generation tests for the gRPC monitor generator (step 04f).
 *
 * Calls generateGrpcMonitorCode directly with inline-mode options and asserts
 * structurally on the returned strings. No subprocess, no file writes.
 */
process.env.CHECKLY_ACCOUNT_NAME ??= 'tool-tests';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  generateGrpcMonitorCode,
  buildMappingCsvForGrpc,
  deriveResponseTimes,
  deriveAssertionLines,
} from '../../src/04f-generate-grpc-monitor-constructs.ts';
import { uniqueLogicalId } from '../../src/shared/utils.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadFixture(name: string): any {
  return JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'unit', name), 'utf-8'));
}

const grpcFixture = loadFixture('grpc-test.json');

const DD_TAG_VARS = ['DD_TAGS_EXCLUDE', 'DD_TAGS_EXCLUDE_ALL', 'DD_TAGS_REMAP'] as const;
let savedTagEnv: Record<string, string | undefined> = {};

before(() => {
  savedTagEnv = {};
  for (const name of DD_TAG_VARS) {
    savedTagEnv[name] = process.env[name];
    delete process.env[name];
  }
});

after(() => {
  for (const name of DD_TAG_VARS) {
    if (savedTagEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedTagEnv[name];
  }
});

describe('generateGrpcMonitorCode: BEHAVIOR mode baseline', () => {
  it('emits a GrpcMonitor constructor call with the derived logical id', () => {
    const output = generateGrpcMonitorCode(grpcFixture, { withAlertChannels: false });
    assert.ok(output.includes('new GrpcMonitor("grpc-unit-grpc-monitor-syn-107-stu", {'), 'must instantiate GrpcMonitor');
  });

  it('emits host and port as request.url / request.port', () => {
    const output = generateGrpcMonitorCode(grpcFixture, { withAlertChannels: false });
    assert.ok(output.includes('url: "orders.example.com"'), 'host must map to request.url');
    assert.ok(output.includes('port: 443'), 'port must appear in the request');
  });

  it('infers BEHAVIOR mode from the presence of method', () => {
    const output = generateGrpcMonitorCode(grpcFixture, { withAlertChannels: false });
    assert.ok(output.includes("mode: 'BEHAVIOR'"), 'method present must imply BEHAVIOR mode');
    assert.ok(
      output.includes("method: \"orders.OrderService/GetOrder\""),
      'method must be emitted verbatim',
    );
    assert.ok(output.includes("serviceDefinition: 'REFLECTION'"), 'default serviceDefinition must be REFLECTION');
  });

  it('emits the request message when the source test provides one', () => {
    const output = generateGrpcMonitorCode(grpcFixture, { withAlertChannels: false });
    assert.ok(
      output.includes('message: "{\\"orderId\\":\\"probe-001\\"}"'),
      'message JSON payload must carry through with escaped quotes',
    );
  });

  it('emits metadata entries as grpcConfig.metadata array', () => {
    const output = generateGrpcMonitorCode(grpcFixture, { withAlertChannels: false });
    assert.ok(output.includes('metadata: ['), 'metadata array must be emitted');
    assert.ok(output.includes('key: "authorization"'), 'metadata key must be emitted');
    assert.ok(output.includes('value: "Bearer example-token"'), 'metadata value must be emitted');
  });

  it('emits statusCode assertion', () => {
    const output = generateGrpcMonitorCode(grpcFixture, { withAlertChannels: false });
    assert.ok(
      output.includes('GrpcAssertionBuilder.statusCode().equals(0)'),
      'statusCode is 0 must map to equals(0)',
    );
  });

  it('derives maxResponseTime and degradedResponseTime from responseTime assertion', () => {
    const output = generateGrpcMonitorCode(grpcFixture, { withAlertChannels: false });
    assert.ok(output.includes('maxResponseTime: 1000'), 'responseTime lessThan 1000 must map to maxResponseTime');
    assert.ok(output.includes('degradedResponseTime: 800'), 'degraded must be floor(max * 0.8)');
  });

  it('appends the migration_check_id traceability tag and preserves live activation', () => {
    const output = generateGrpcMonitorCode(grpcFixture, { withAlertChannels: false });
    assert.ok(output.includes('migration_check_id:syn-107-stu'), 'traceability tag must carry the public_id');
    assert.ok(output.includes('activated: true,'), 'live status must map to activated: true');
  });

  it('does not emit alertChannels in inline mode', () => {
    const output = generateGrpcMonitorCode(grpcFixture, { withAlertChannels: false });
    assert.ok(!output.includes('alertChannels'), 'inline mode must not reference alertChannels');
  });

  it('throws when the source config is missing host or port', () => {
    const noHost = structuredClone(grpcFixture);
    delete noHost.config.request.host;
    assert.throws(() => generateGrpcMonitorCode(noHost, { withAlertChannels: false }), /Missing host\/port/);

    const noPort = structuredClone(grpcFixture);
    delete noPort.config.request.port;
    assert.throws(() => generateGrpcMonitorCode(noPort, { withAlertChannels: false }), /Missing host\/port/);
  });
});

describe('generateGrpcMonitorCode: HEALTH mode', () => {
  it('infers HEALTH mode when callType is healthcheck', () => {
    const fixture = structuredClone(grpcFixture);
    delete fixture.config.request.method;
    delete fixture.config.request.message;
    fixture.config.request.callType = 'healthcheck';
    fixture.config.request.service = 'orders.OrderService';
    fixture.config.assertions = [
      { type: 'grpcHealthcheckStatus', operator: 'is', target: 1 },
    ];
    const output = generateGrpcMonitorCode(fixture, { withAlertChannels: false });
    assert.ok(output.includes("mode: 'HEALTH'"), 'callType healthcheck must imply HEALTH mode');
    assert.ok(output.includes('service: "orders.OrderService"'), 'service must be emitted for HEALTH mode');
    assert.ok(
      output.includes('GrpcAssertionBuilder.healthCheckStatus().equals(1)'),
      'healthcheckStatus must map to healthCheckStatus()',
    );
    assert.ok(!output.includes('method:'), 'HEALTH mode must not emit method');
  });

  it('defaults to HEALTH mode when method is absent and callType is unset', () => {
    const fixture = structuredClone(grpcFixture);
    delete fixture.config.request.method;
    delete fixture.config.request.message;
    const output = generateGrpcMonitorCode(fixture, { withAlertChannels: false });
    assert.ok(output.includes("mode: 'HEALTH'"), 'missing method must default to HEALTH mode');
  });
});

describe('generateGrpcMonitorCode: warning emission', () => {
  it('emits a WARNING comment when the source test ships a compressedProtoFile', () => {
    const fixture = structuredClone(grpcFixture);
    fixture.config.request.compressedProtoFile = 'base64-blob-here';
    const output = generateGrpcMonitorCode(fixture, { withAlertChannels: false });
    assert.ok(
      output.includes('WARNING: Source test ships a compressedProtoFile'),
      'compressedProtoFile must emit a WARNING comment',
    );
  });
});

describe('step 04f logical-id and CSV parity (grpc)', () => {
  it('derives the logical id from the shared helper (prefix, name slug, public_id)', () => {
    const output = generateGrpcMonitorCode(grpcFixture, { withAlertChannels: false });
    const expected = uniqueLogicalId('grpc', grpcFixture.name, grpcFixture.public_id);
    assert.equal(expected, 'grpc-unit-grpc-monitor-syn-107-stu', 'sanity: helper produces the pinned id');
    assert.ok(output.includes(`new GrpcMonitor("${expected}", {`), 'emitted id must equal the shared-helper output');
  });

  it('same-name grpc tests differing only in public_id emit distinct logical ids', () => {
    const a = structuredClone(grpcFixture);
    const b = structuredClone(grpcFixture);
    a.public_id = 'syn-307-aaa';
    b.public_id = 'syn-307-bbb';
    const idA = generateGrpcMonitorCode(a, { withAlertChannels: false }).match(/new GrpcMonitor\("([^"]+)"/)?.[1];
    const idB = generateGrpcMonitorCode(b, { withAlertChannels: false }).match(/new GrpcMonitor\("([^"]+)"/)?.[1];
    assert.ok(idA && idB, 'both monitors must carry a logical id');
    assert.notEqual(idA, idB, 'same-name grpc monitors must not collapse to one logical id');
  });

  it('standalone grpc mapping CSV logical id equals the emit-site uniqueLogicalId', () => {
    const csv = buildMappingCsvForGrpc([grpcFixture]);
    const row = csv.trim().split('\n')[1];
    const checklyLogicalId = row.split(',')[2];
    const expected = uniqueLogicalId('grpc', grpcFixture.name, grpcFixture.public_id);
    assert.equal(checklyLogicalId, expected, 'CSV checkly_logical_id must match the construct logical id');
  });
});

describe('deriveResponseTimes', () => {
  it('returns max + floor(max * 0.8) degraded for a lessThan assertion', () => {
    assert.deepEqual(
      deriveResponseTimes([{ type: 'responseTime', operator: 'lessThan', target: 2000 }]),
      { maxResponseTime: 2000, degradedResponseTime: 1600 },
    );
  });

  it('caps max at the Checkly GrpcMonitor limit of 180000', () => {
    assert.deepEqual(
      deriveResponseTimes([{ type: 'responseTime', operator: 'lessThan', target: 300000 }]),
      { maxResponseTime: 180000, degradedResponseTime: 144000 },
    );
  });

  it('returns empty when no responseTime assertion present', () => {
    assert.deepEqual(deriveResponseTimes([]), {});
  });
});

describe('deriveAssertionLines', () => {
  it('skips responseTime assertions (handled by maxResponseTime)', () => {
    const lines = deriveAssertionLines(
      [{ type: 'responseTime', operator: 'lessThan', target: 1000 }],
      'BEHAVIOR',
    );
    assert.equal(lines.length, 0);
  });

  it('maps grpcMetadata to responseMetadata(key).<op>(target)', () => {
    const lines = deriveAssertionLines(
      [{ type: 'grpcMetadata', operator: 'contains', property: 'content-type', target: 'grpc' }],
      'BEHAVIOR',
    );
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes('responseMetadata("content-type").contains("grpc")'));
  });

  it('maps grpcProto with property to responseMessage(path).<op>(target)', () => {
    const lines = deriveAssertionLines(
      [{ type: 'grpcProto', operator: 'notEmpty', property: '$.status' }],
      'BEHAVIOR',
    );
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes('responseMessage("$.status").notEmpty("")'));
  });

  it('emits healthCheckStatus only in HEALTH mode', () => {
    const health = deriveAssertionLines(
      [{ type: 'grpcHealthcheckStatus', operator: 'is', target: 1 }],
      'HEALTH',
    );
    const behavior = deriveAssertionLines(
      [{ type: 'grpcHealthcheckStatus', operator: 'is', target: 1 }],
      'BEHAVIOR',
    );
    assert.equal(health.length, 1);
    assert.equal(behavior.length, 0, 'healthcheckStatus in BEHAVIOR mode must be skipped');
  });

  it('skips assertions with unknown operators', () => {
    const lines = deriveAssertionLines(
      [{ type: 'grpcMetadata', operator: 'wacky', property: 'x', target: 'y' }],
      'BEHAVIOR',
    );
    assert.equal(lines.length, 0);
  });
});

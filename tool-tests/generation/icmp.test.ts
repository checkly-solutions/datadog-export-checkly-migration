/**
 * Generation tests for the ICMP monitor generator.
 *
 * Calls generateIcmpMonitorCode (step 04e) directly with inline-mode options
 * ({ withAlertChannels: false }) and asserts structurally on the returned
 * strings. No subprocess, no file writes; structural assertions only.
 */
process.env.CHECKLY_ACCOUNT_NAME ??= 'tool-tests';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  generateIcmpMonitorCode,
  buildMappingCsvForIcmp,
  derivePacketLossThresholds,
  deriveLatencyAssertions,
} from '../../src/04e-generate-icmp-monitor-constructs.ts';
import { uniqueLogicalId } from '../../src/shared/utils.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadFixture(name: string): any {
  return JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'unit', name), 'utf-8'));
}

const icmpFixture = loadFixture('icmp-test.json');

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

describe('generateIcmpMonitorCode: inline mode baseline', () => {
  it('emits an IcmpMonitor constructor call with the derived logical id', () => {
    const output = generateIcmpMonitorCode(icmpFixture, { withAlertChannels: false });
    assert.ok(output.includes('new IcmpMonitor("icmp-unit-icmp-monitor-syn-106-pqr", {'), 'must instantiate IcmpMonitor');
  });

  it('emits the host as request.hostname', () => {
    const output = generateIcmpMonitorCode(icmpFixture, { withAlertChannels: false });
    assert.ok(output.includes('hostname: "198.51.100.42"'), 'host must map to request.hostname');
  });

  it('maps number_of_packets to request.pingCount, capped at Checkly maximum', () => {
    const output = generateIcmpMonitorCode(icmpFixture, { withAlertChannels: false });
    assert.ok(output.includes('pingCount: 4'), 'DD number_of_packets must map to request.pingCount');
  });

  it('caps pingCount at 50 when the source value exceeds Checkly maximum', () => {
    const fixture = structuredClone(icmpFixture);
    fixture.options.number_of_packets = 100;
    const output = generateIcmpMonitorCode(fixture, { withAlertChannels: false });
    assert.ok(output.includes('pingCount: 50'), 'pingCount must cap at 50');
  });

  it('maps packetLossPercentage lessThan to maxPacketLossThreshold + floor(max/2) degraded', () => {
    const output = generateIcmpMonitorCode(icmpFixture, { withAlertChannels: false });
    assert.ok(output.includes('maxPacketLossThreshold: 20'), 'packetLossPercentage must map to maxPacketLossThreshold');
    assert.ok(output.includes('degradedPacketLossThreshold: 10'), 'degraded must be floor(max / 2)');
  });

  it('emits a latency assertion line per DD latency assertion', () => {
    const output = generateIcmpMonitorCode(icmpFixture, { withAlertChannels: false });
    assert.ok(
      output.includes("IcmpAssertionBuilder.latency('avg').lessThan(100)"),
      'avg latency assertion must emit the matching builder call',
    );
    assert.ok(
      output.includes("IcmpAssertionBuilder.latency('max').lessThan(300)"),
      'max latency assertion must emit the matching builder call',
    );
  });

  it('appends the migration_check_id traceability tag and preserves live activation', () => {
    const output = generateIcmpMonitorCode(icmpFixture, { withAlertChannels: false });
    assert.ok(output.includes('migration_check_id:syn-106-pqr'), 'traceability tag must carry the public_id');
    assert.ok(output.includes('activated: true,'), 'live status must map to activated: true');
  });

  it('does not emit alertChannels in inline mode', () => {
    const output = generateIcmpMonitorCode(icmpFixture, { withAlertChannels: false });
    assert.ok(!output.includes('alertChannels'), 'inline mode must not reference alertChannels');
  });

  it('throws when the source config is missing host', () => {
    const fixture = structuredClone(icmpFixture);
    delete fixture.config.request.host;
    assert.throws(
      () => generateIcmpMonitorCode(fixture, { withAlertChannels: false }),
      /Missing host in ICMP test config/,
    );
  });
});

describe('step 04e logical-id and CSV parity (icmp)', () => {
  it('derives the logical id from the shared helper (prefix, name slug, public_id)', () => {
    const output = generateIcmpMonitorCode(icmpFixture, { withAlertChannels: false });
    const expected = uniqueLogicalId('icmp', icmpFixture.name, icmpFixture.public_id);
    assert.equal(expected, 'icmp-unit-icmp-monitor-syn-106-pqr', 'sanity: helper produces the pinned id');
    assert.ok(output.includes(`new IcmpMonitor("${expected}", {`), 'emitted id must equal the shared-helper output');
  });

  it('same-name icmp tests differing only in public_id emit distinct logical ids', () => {
    const a = structuredClone(icmpFixture);
    const b = structuredClone(icmpFixture);
    a.public_id = 'syn-306-aaa';
    b.public_id = 'syn-306-bbb';
    const idA = generateIcmpMonitorCode(a, { withAlertChannels: false }).match(/new IcmpMonitor\("([^"]+)"/)?.[1];
    const idB = generateIcmpMonitorCode(b, { withAlertChannels: false }).match(/new IcmpMonitor\("([^"]+)"/)?.[1];
    assert.ok(idA && idB, 'both monitors must carry a logical id');
    assert.notEqual(idA, idB, 'same-name icmp monitors must not collapse to one logical id');
  });

  it('dedups public locations through the shared normalizer', () => {
    const fixture = structuredClone(icmpFixture);
    fixture.locations = ['aws:us-east-1', 'us-east-1'];
    const output = generateIcmpMonitorCode(fixture, { withAlertChannels: false });
    assert.ok(output.includes('locations: ["us-east-1"]'), 'aws:us-east-1 and us-east-1 must dedup to a single entry');
  });

  it('standalone icmp mapping CSV logical id equals the emit-site uniqueLogicalId', () => {
    const csv = buildMappingCsvForIcmp([icmpFixture]);
    const row = csv.trim().split('\n')[1];
    const checklyLogicalId = row.split(',')[2];
    const expected = uniqueLogicalId('icmp', icmpFixture.name, icmpFixture.public_id);
    assert.equal(checklyLogicalId, expected, 'CSV checkly_logical_id must match the construct logical id');
  });
});

describe('derivePacketLossThresholds', () => {
  it('returns max + floor(max/2) degraded for a lessThan assertion', () => {
    assert.deepEqual(
      derivePacketLossThresholds([{ type: 'packetLossPercentage', operator: 'lessThan', target: 30 }]),
      { maxPacketLossThreshold: 30, degradedPacketLossThreshold: 15 },
    );
  });

  it('clamps max above 100 to 100', () => {
    assert.deepEqual(
      derivePacketLossThresholds([{ type: 'packetLossPercentage', operator: 'lessThan', target: 150 }]),
      { maxPacketLossThreshold: 100, degradedPacketLossThreshold: 50 },
    );
  });

  it('returns empty when no packetLossPercentage assertion present', () => {
    assert.deepEqual(
      derivePacketLossThresholds([{ type: 'latency', operator: 'lessThan', target: 100 }]),
      {},
    );
  });
});

describe('deriveLatencyAssertions', () => {
  it('emits one builder line per valid latency assertion', () => {
    const lines = deriveLatencyAssertions([
      { type: 'latency', operator: 'lessThan', property: 'avg', target: 100 },
      { type: 'latency', operator: 'lessThan', property: 'max', target: 300 },
    ]);
    assert.equal(lines.length, 2);
    assert.ok(lines[0].includes("latency('avg').lessThan(100)"));
    assert.ok(lines[1].includes("latency('max').lessThan(300)"));
  });

  it('skips latency assertions with unknown properties', () => {
    const lines = deriveLatencyAssertions([
      { type: 'latency', operator: 'lessThan', property: 'p99', target: 100 },
    ]);
    assert.equal(lines.length, 0);
  });

  it('skips latency assertions with unsupported operators', () => {
    const lines = deriveLatencyAssertions([
      { type: 'latency', operator: 'equals', property: 'avg', target: 100 },
    ]);
    assert.equal(lines.length, 0);
  });
});

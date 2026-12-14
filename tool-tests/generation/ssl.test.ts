/**
 * Generation tests for the SSL monitor generator.
 *
 * Calls generateSslMonitorCode (step 04d) directly with inline-mode options
 * ({ withAlertChannels: false }) and asserts structurally on the returned
 * strings. No subprocess, no file writes; structural assertions only, never
 * snapshots.
 */
process.env.CHECKLY_ACCOUNT_NAME ??= 'tool-tests';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  generateSslMonitorCode,
  buildMappingCsvForSsl,
  deriveCertExpiryDays,
  deriveResponseTimes,
} from '../../src/04d-generate-ssl-monitor-constructs.ts';
import { uniqueLogicalId } from '../../src/shared/utils.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadFixture(name: string): any {
  return JSON.parse(
    readFileSync(join(__dirname, '..', 'fixtures', 'unit', name), 'utf-8')
  );
}

const sslFixture = loadFixture('ssl-test.json');

/**
 * The generator calls filterAndRemapTags, which reads DD_TAGS_EXCLUDE,
 * DD_TAGS_EXCLUDE_ALL, and DD_TAGS_REMAP at call time. Snapshot and clear all
 * three before the tests and restore them exactly afterwards.
 */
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
    if (savedTagEnv[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = savedTagEnv[name];
    }
  }
});

describe('generateSslMonitorCode: inline mode baseline', () => {
  it('emits an SslMonitor constructor call with the derived logical id', () => {
    const output = generateSslMonitorCode(sslFixture, { withAlertChannels: false });
    assert.ok(output.includes('new SslMonitor("ssl-unit-ssl-monitor-syn-105-mno", {'), 'must instantiate SslMonitor');
  });

  it('emits the host as request.hostname with the port', () => {
    const output = generateSslMonitorCode(sslFixture, { withAlertChannels: false });
    assert.ok(output.includes('hostname: "www.example.com"'), 'host must map to request.hostname');
    assert.ok(output.includes('port: 443'), 'port must appear in the request');
  });

  it('emits the servername as sslConfig.serverName when present', () => {
    const output = generateSslMonitorCode(sslFixture, { withAlertChannels: false });
    assert.ok(output.includes('serverName: "www.example.com"'), 'servername must map to sslConfig.serverName');
  });

  it('maps certificate isInMoreThan N to both alertDaysBeforeExpiry and a hard daysUntilExpiry assertion', () => {
    const output = generateSslMonitorCode(sslFixture, { withAlertChannels: false });
    assert.ok(output.includes('alertDaysBeforeExpiry: 30'), 'cert threshold must set sslConfig.alertDaysBeforeExpiry');
    assert.ok(
      output.includes("SslAssertionBuilder.certificate('daysUntilExpiry').greaterThan(30)"),
      'cert threshold must also emit a hard daysUntilExpiry assertion'
    );
  });

  it('derives maxResponseTime and degradedResponseTime from the responseTime assertion', () => {
    const output = generateSslMonitorCode(sslFixture, { withAlertChannels: false });
    assert.ok(output.includes('maxResponseTime: 5000'), 'responseTime lessThan 5000 must map to maxResponseTime');
    assert.ok(output.includes('degradedResponseTime: 4000'), 'degraded must be floor(max * 0.8)');
  });

  it('defaults to port 443 when the source test omits it', () => {
    const fixture = structuredClone(sslFixture);
    delete fixture.config.request.port;
    const output = generateSslMonitorCode(fixture, { withAlertChannels: false });
    assert.ok(output.includes('port: 443'), 'missing DD port must default to 443');
  });

  it('emits skipChainValidation: true when accept_self_signed is set', () => {
    const fixture = structuredClone(sslFixture);
    fixture.options.accept_self_signed = true;
    const output = generateSslMonitorCode(fixture, { withAlertChannels: false });
    assert.ok(output.includes('skipChainValidation: true'), 'accept_self_signed must map to sslConfig.skipChainValidation');
  });

  it('omits alertDaysBeforeExpiry and the hard expiry assertion when no certificate assertion is present', () => {
    const fixture = structuredClone(sslFixture);
    fixture.config.assertions = fixture.config.assertions.filter(
      (a: any) => a.type !== 'certificate'
    );
    const output = generateSslMonitorCode(fixture, { withAlertChannels: false });
    assert.ok(!output.includes('alertDaysBeforeExpiry'), 'missing cert assertion must not emit alertDaysBeforeExpiry');
    assert.ok(!output.includes('daysUntilExpiry'), 'missing cert assertion must not emit a daysUntilExpiry assertion');
    assert.ok(output.includes('assertions: []'), 'missing cert assertion must leave assertions empty');
  });

  it('appends the migration_check_id traceability tag and preserves live activation', () => {
    const output = generateSslMonitorCode(sslFixture, { withAlertChannels: false });
    assert.ok(output.includes('migration_check_id:syn-105-mno'), 'traceability tag must carry the public_id');
    assert.ok(output.includes('activated: true,'), 'live status must map to activated: true');
  });

  it('does not emit alertChannels in inline mode', () => {
    const output = generateSslMonitorCode(sslFixture, { withAlertChannels: false });
    assert.ok(!output.includes('alertChannels'), 'inline mode must not reference alertChannels');
  });

  it('throws when the source config is missing host', () => {
    const fixture = structuredClone(sslFixture);
    delete fixture.config.request.host;
    assert.throws(
      () => generateSslMonitorCode(fixture, { withAlertChannels: false }),
      /Missing host in SSL test config/
    );
  });
});

describe('step 04d logical-id and CSV parity (ssl)', () => {
  it('derives the logical id from the shared helper (prefix, name slug, public_id)', () => {
    const output = generateSslMonitorCode(sslFixture, { withAlertChannels: false });
    const expected = uniqueLogicalId('ssl', sslFixture.name, sslFixture.public_id);
    assert.equal(expected, 'ssl-unit-ssl-monitor-syn-105-mno', 'sanity: helper produces the pinned id');
    assert.ok(output.includes(`new SslMonitor("${expected}", {`), 'emitted id must equal the shared-helper output');
  });

  it('same-name ssl tests differing only in public_id emit distinct logical ids', () => {
    const a = structuredClone(sslFixture);
    const b = structuredClone(sslFixture);
    a.public_id = 'syn-305-aaa';
    b.public_id = 'syn-305-bbb';
    const idA = generateSslMonitorCode(a, { withAlertChannels: false }).match(/new SslMonitor\("([^"]+)"/)?.[1];
    const idB = generateSslMonitorCode(b, { withAlertChannels: false }).match(/new SslMonitor\("([^"]+)"/)?.[1];
    assert.ok(idA && idB, 'both monitors must carry a logical id');
    assert.notEqual(idA, idB, 'same-name ssl monitors must not collapse to one logical id');
  });

  it('dedups public locations through the shared normalizer', () => {
    const fixture = structuredClone(sslFixture);
    fixture.locations = ['aws:us-east-1', 'us-east-1'];
    const output = generateSslMonitorCode(fixture, { withAlertChannels: false });
    assert.ok(output.includes('locations: ["us-east-1"]'), 'aws:us-east-1 and us-east-1 must dedup to a single entry');
  });

  it('standalone ssl mapping CSV logical id equals the emit-site uniqueLogicalId', () => {
    const csv = buildMappingCsvForSsl([sslFixture]);
    const row = csv.trim().split('\n')[1];
    const checklyLogicalId = row.split(',')[2];
    const expected = uniqueLogicalId('ssl', sslFixture.name, sslFixture.public_id);
    assert.equal(checklyLogicalId, expected, 'CSV checkly_logical_id must match the construct logical id');
  });
});

describe('deriveCertExpiryDays', () => {
  it('returns the target of a certificate isInMoreThan assertion', () => {
    assert.equal(
      deriveCertExpiryDays([{ type: 'certificate', operator: 'isInMoreThan', target: 45 }]),
      45
    );
  });

  it('accepts the moreThan operator alias', () => {
    assert.equal(
      deriveCertExpiryDays([{ type: 'certificate', operator: 'moreThan', target: 30 }]),
      30
    );
  });

  it('returns null when the assertion list is missing or empty', () => {
    assert.equal(deriveCertExpiryDays(undefined), null);
    assert.equal(deriveCertExpiryDays([]), null);
  });

  it('returns null for non-certificate assertions', () => {
    assert.equal(
      deriveCertExpiryDays([{ type: 'responseTime', operator: 'lessThan', target: 1000 }]),
      null
    );
  });

  it('returns null for zero or negative targets', () => {
    assert.equal(
      deriveCertExpiryDays([{ type: 'certificate', operator: 'isInMoreThan', target: 0 }]),
      null
    );
    assert.equal(
      deriveCertExpiryDays([{ type: 'certificate', operator: 'isInMoreThan', target: -1 }]),
      null
    );
  });
});

describe('deriveResponseTimes', () => {
  it('maps lessThan to maxResponseTime with floor(max * 0.8) degraded', () => {
    assert.deepEqual(
      deriveResponseTimes([{ type: 'responseTime', operator: 'lessThan', target: 2000 }]),
      { maxResponseTime: 2000, degradedResponseTime: 1600 }
    );
  });

  it('caps maxResponseTime at the SslMonitor construct limit of 30000', () => {
    assert.deepEqual(
      deriveResponseTimes([{ type: 'responseTime', operator: 'lessThan', target: 60000 }]),
      { maxResponseTime: 30000, degradedResponseTime: 24000 }
    );
  });

  it('returns an empty object when no responseTime assertion is present', () => {
    assert.deepEqual(
      deriveResponseTimes([{ type: 'certificate', operator: 'isInMoreThan', target: 30 }]),
      {}
    );
  });
});

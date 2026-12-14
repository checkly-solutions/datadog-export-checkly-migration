/**
 * Generates Checkly IcmpMonitor constructs from Datadog ICMP synthetic tests.
 *
 * Two output modes:
 *
 *   1) Inline (default) — writes ICMP files into the main migration project
 *      alongside api/tcp/dns/multi/browser checks at
 *      <outputRoot>/__checks__/icmp/{public,private}/.
 *
 *   2) Standalone project — set CHECKLY_ICMP_PROJECT_NAME=<slug>. Writes a
 *      fully self-contained Checkly project to ./checkly-migrated/<slug>/
 *      with its own configs, package.json, README, alertChannels,
 *      variables, and update-mapping script. Mirrors the 04b/04c layout.
 *
 * Datadog ICMP test → Checkly IcmpMonitor mapping:
 *   config.request.host                                   → request.hostname
 *   options.number_of_packets (DD: default 4, max 10)     → request.pingCount
 *                                                           (Checkly: default 10, max 50)
 *   assertions[packetLossPercentage lessThan N]           → maxPacketLossThreshold: N
 *                                                           + degraded = floor(N * 0.5)
 *   assertions[latency lessThan T, property: 'avg|min|max'] →
 *                                                           IcmpAssertionBuilder.latency(property).lessThan(T)
 *   options.tick_every                                    → frequency
 *   options.retry                                         → retryStrategy (linear)
 *   options.monitor_priority                              → priority:P<n> tag
 *   status === 'live'                                     → activated: true
 *   locations / privateLocations                          → locations / privateLocations
 */

import { readFile, writeFile, mkdir, copyFile } from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'node:url';
import {
  sanitizeFilename,
  uniqueLogicalId,
  hasPrivateLocations,
  convertFrequency,
  escapeString,
  filterAndRemapTags,
  priorityTag,
  normalizePublicChecklyLocations,
} from './shared/utils.ts';
import { getOutputRoot, getExportsDir } from './shared/output-config.ts';

interface DatadogAssertion {
  type: string;
  operator: string;
  target?: number | string;
  property?: string;
}

interface DatadogRetry {
  count?: number;
  interval?: number;
}

interface DatadogIcmpTest {
  public_id: string;
  name: string;
  type: string;
  subtype?: string;
  status?: string;
  tags?: string[];
  locations: string[];
  privateLocations: string[];
  originalLocations: string[];
  config?: {
    request?: {
      host?: string;
    };
    assertions?: DatadogAssertion[];
  };
  options?: {
    tick_every?: number;
    retry?: DatadogRetry;
    monitor_priority?: number;
    number_of_packets?: number;
  };
  message?: string;
  monitor_id?: number;
}

interface ApiTestsFile {
  exportedAt: string;
  site: string;
  count: number;
  tests: DatadogIcmpTest[];
}

interface GeneratedFile {
  name: string;
  filename: string;
}

interface GenerateOptions {
  withAlertChannels?: boolean;
}

/** Checkly IcmpMonitor.request.pingCount accepts 1-50. */
const CHECKLY_ICMP_MAX_PING_COUNT = 50;
/** Latency assertion properties Checkly accepts. */
const VALID_LATENCY_PROPERTIES = new Set(['avg', 'min', 'max', 'stdDev']);

/**
 * Pull the packet-loss failure threshold out of a Datadog packetLossPercentage
 * assertion. The shape is { type: 'packetLossPercentage', operator: 'lessThan',
 * target: N } — "N percent packet loss fails the check".
 *
 * Checkly's native field is `maxPacketLossThreshold`. The degraded threshold
 * defaults to half the failure threshold to match the "warning before alert"
 * pattern the other generators use.
 */
export function derivePacketLossThresholds(assertions: DatadogAssertion[] | undefined): {
  maxPacketLossThreshold?: number;
  degradedPacketLossThreshold?: number;
} {
  if (!assertions) return {};
  const assertion = assertions.find(
    a => a.type === 'packetLossPercentage' && (a.operator === 'lessThan' || a.operator === 'lessThanOrEqual'),
  );
  if (!assertion || typeof assertion.target !== 'number') return {};
  const max = Math.max(0, Math.min(100, assertion.target));
  const degraded = Math.max(0, Math.floor(max / 2));
  return { maxPacketLossThreshold: max, degradedPacketLossThreshold: degraded };
}

/**
 * Convert every Datadog latency assertion into a Checkly
 * IcmpAssertionBuilder.latency(property).lessThan(target) line.
 *
 * Datadog shape: { type: 'latency', property: 'avg'|'min'|'max', operator: 'lessThan', target: N }
 * Checkly builder expects property ∈ {avg, min, max, stdDev}, so Datadog's
 * property names map 1:1 without rewriting.
 */
export function deriveLatencyAssertions(assertions: DatadogAssertion[] | undefined): string[] {
  if (!assertions) return [];
  const lines: string[] = [];
  for (const a of assertions) {
    if (a.type !== 'latency') continue;
    if (a.operator !== 'lessThan' && a.operator !== 'lessThanOrEqual') continue;
    if (typeof a.target !== 'number') continue;
    if (!a.property || !VALID_LATENCY_PROPERTIES.has(a.property)) continue;
    lines.push(`    IcmpAssertionBuilder.latency('${a.property}').lessThan(${a.target}),`);
  }
  return lines;
}

/** Map Datadog retry options to a Checkly LinearRetryStrategy. */
export function generateRetryStrategy(retry: DatadogRetry | undefined): string {
  if (!retry || !retry.count) return 'RetryStrategyBuilder.noRetries()';
  const opts: string[] = [`maxRetries: ${retry.count}`];
  if (typeof retry.interval === 'number' && retry.interval > 0) {
    const baseBackoffSeconds = Math.max(1, Math.round(retry.interval / 1000));
    opts.push(`baseBackoffSeconds: ${baseBackoffSeconds}`);
  }
  return `RetryStrategyBuilder.linearStrategy({
    ${opts.join(',\n    ')},
  })`;
}

export function generateIcmpMonitorCode(test: DatadogIcmpTest, opts: GenerateOptions = {}): string {
  const host = test.config?.request?.host;
  if (!host) {
    throw new Error(`Missing host in ICMP test config (publicId=${test.public_id})`);
  }

  const logicalId = uniqueLogicalId('icmp', test.name, test.public_id);

  const processedTags = filterAndRemapTags(test.tags || []);
  processedTags.push(`migration_check_id:${test.public_id}`);
  const ptag = priorityTag(test.options?.monitor_priority);
  if (ptag) processedTags.push(ptag);

  const { maxPacketLossThreshold, degradedPacketLossThreshold } = derivePacketLossThresholds(test.config?.assertions);
  const latencyAssertions = deriveLatencyAssertions(test.config?.assertions);
  const frequency = convertFrequency(test.options?.tick_every);
  const cleanLocations = normalizePublicChecklyLocations(test.locations || []);
  const privateLocations = test.privateLocations || [];
  const activated = (test.status || 'live') === 'live';

  const ddPingCount = typeof test.options?.number_of_packets === 'number' ? test.options.number_of_packets : undefined;
  const pingCount = ddPingCount !== undefined
    ? Math.max(1, Math.min(CHECKLY_ICMP_MAX_PING_COUNT, Math.floor(ddPingCount)))
    : undefined;

  const requestLines: string[] = [
    `    hostname: "${escapeString(host)}",`,
  ];
  if (pingCount !== undefined) requestLines.push(`    pingCount: ${pingCount},`);

  const assertionBlock = latencyAssertions.length > 0
    ? `    assertions: [\n${latencyAssertions.join('\n')}\n    ],\n`
    : '';

  const thresholdLines: string[] = [];
  if (degradedPacketLossThreshold !== undefined) {
    thresholdLines.push(`degradedPacketLossThreshold: ${degradedPacketLossThreshold},`);
  }
  if (maxPacketLossThreshold !== undefined) {
    thresholdLines.push(`maxPacketLossThreshold: ${maxPacketLossThreshold},`);
  }

  const alertChannelsImport = opts.withAlertChannels
    ? '\nimport { alertChannels } from "../../../default_resources/alertChannels";\n'
    : '';
  const alertChannelsProp = opts.withAlertChannels ? '  alertChannels,\n' : '';

  return `/**
 * Migrated from Datadog Synthetic: ${test.public_id}
 */
import {
  IcmpMonitor,
  IcmpAssertionBuilder,
  Frequency,
  RetryStrategyBuilder,
} from "checkly/constructs";${alertChannelsImport}

new IcmpMonitor("${logicalId}", {
  name: "${escapeString(test.name)}",
  tags: ${JSON.stringify(processedTags)},
  request: {
${requestLines.join('\n')}
${assertionBlock}  },
  frequency: Frequency.${frequency},
  locations: ${JSON.stringify(cleanLocations)},${privateLocations.length > 0 ? `\n  privateLocations: ${JSON.stringify(privateLocations)},` : ''}
${thresholdLines.length > 0 ? '  ' + thresholdLines.join('\n  ') + '\n' : ''}  activated: ${activated}, // Preserves paused status from Datadog (status !== 'live' -> activated: false)
  muted: false,
  retryStrategy: ${generateRetryStrategy(test.options?.retry)},
${alertChannelsProp}});
`;
}

export function generateIndexFile(generatedFiles: GeneratedFile[]): string {
  const imports = generatedFiles.map(f => `import "./${f.filename.replace('.ts', '')}";`);
  return `/**
 * Auto-generated index file for all ICMP monitors
 * Generated from Datadog export
 */

${imports.join('\n')}
`;
}

export function csvEscapeField(value: string): string {
  if (value.includes(',') || value.includes('"') || value.includes('\n')) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function buildMappingCsvForIcmp(tests: DatadogIcmpTest[]): string {
  const header = 'datadog_public_id,datadog_name,checkly_logical_id,checkly_uuid,check_type,location_type,dd_locations,checkly_locations,filename';
  const rows: string[] = [header];
  for (const test of tests) {
    const filename = `${sanitizeFilename(test.name, test.public_id)}.check.ts`;
    const checklyId = uniqueLogicalId('icmp', test.name, test.public_id);
    const locationType = test.privateLocations && test.privateLocations.length > 0 ? 'private' : 'public';
    const ddLocs = csvEscapeField((test.originalLocations || []).join(';'));
    const checklyLocs = csvEscapeField([...(test.locations || []), ...(test.privateLocations || [])].join(';'));
    rows.push(`${test.public_id},${csvEscapeField(test.name)},${checklyId},FILL_AFTER_DEPLOY,icmp,${locationType},${ddLocs},${checklyLocs},${filename}`);
  }
  return rows.join('\n') + '\n';
}

const STANDALONE_SCAFFOLDING = {
  alertChannels: `import { EmailAlertChannel } from "checkly/constructs";

/**
 * Default Alert Channels for the ICMP monitors project.
 */

export const emailChannel = new EmailAlertChannel("email-channel-1", {
  address: "alerts@example.com",
});

export const alertChannels = [emailChannel];
`,

  checklyConfig: (projectName: string, logicalId: string) =>
    `import { defineConfig } from "checkly";

const config = defineConfig({
  projectName: \`${projectName} - all ICMP monitors\`,
  logicalId: \`${logicalId}\`,
  repoUrl: "",
  checks: {
    activated: true,
    muted: false,
    runtimeId: "2025.04",
    checkMatch: "__checks__/**/**/*.check.ts",
    ignoreDirectoriesMatch: [],
  },
  cli: {
    runLocation: "us-west-1",
  },
});

export default config;
`,

  checklyPrivateConfig: (projectName: string, logicalId: string) =>
    `import { defineConfig } from "checkly";

const config = defineConfig({
  projectName: \`${projectName} - private ICMP monitors\`,
  logicalId: \`${logicalId}-private\`,
  repoUrl: "",
  checks: {
    activated: true,
    muted: false,
    runtimeId: "2025.04",
    checkMatch: "__checks__/**/private/*.check.ts",
    ignoreDirectoriesMatch: [],
  },
  cli: {
    privateRunLocation: "some-private-location-slug",
  },
});

export default config;
`,

  checklyPublicConfig: (projectName: string, logicalId: string) =>
    `import { defineConfig } from "checkly";

const config = defineConfig({
  projectName: \`${projectName} - public ICMP monitors\`,
  logicalId: \`${logicalId}-public\`,
  repoUrl: "",
  checks: {
    activated: true,
    muted: false,
    runtimeId: "2025.04",
    checkMatch: "__checks__/**/public/*.check.ts",
    ignoreDirectoriesMatch: [],
  },
  cli: {
    runLocation: "us-west-1",
  },
});

export default config;
`,

  packageJson: (projectName: string) =>
    `${JSON.stringify(
      {
        name: `checkly-${projectName}`,
        private: true,
        scripts: {
          'test:private': 'npx checkly test --config=./checkly.private.config.ts --record',
          'test:public': 'npx checkly test --config=./checkly.public.config.ts --record',
          'deploy:private': 'npx checkly deploy --config=./checkly.private.config.ts --force',
          'deploy:public': 'npx checkly deploy --config=./checkly.public.config.ts --force',
          'create-variables': 'ts-node variables/create-variables.ts',
          'delete-variables': 'ts-node variables/delete-variables.ts',
          'update-mapping': 'ts-node update-mapping.ts',
        },
        devDependencies: {
          checkly: '^8.15.0',
          'ts-node': '^10.9.2',
          typescript: '^5.9.3',
        },
      },
      null,
      2,
    )}\n`,

  readme: (projectName: string, sourceProjectName: string, counts: { public: number; private: number }) =>
    `# ${projectName} — Checkly ICMP Monitors

This directory contains a **standalone Checkly project** with ICMP monitors migrated from Datadog Synthetic ${'`icmp`'} subtype tests. It was split out from the main migration (\`${sourceProjectName}\`) so ICMP can be deployed independently — useful when you don't want to re-deploy the rest of the migrated checks.

## Contents

- **Public ICMP monitors:** ${counts.public}
- **Private ICMP monitors:** ${counts.private}

See the main project's README.md for how to install, test, and deploy.

## Resources

- [Checkly ICMP Monitor docs](https://www.checklyhq.com/docs/constructs/icmp-monitor/)
- [Checkly CLI Reference](https://www.checklyhq.com/docs/cli/)
`,
};

export async function writeStandaloneScaffolding(
  destRoot: string,
  projectName: string,
  logicalId: string,
  sourceRoot: string,
  sourceProjectName: string,
  counts: { public: number; private: number },
  icmpTests: DatadogIcmpTest[],
): Promise<string[]> {
  const written: string[] = [];
  const writeIfMissing = async (relPath: string, content: string) => {
    const full = path.join(destRoot, relPath);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, 'utf-8');
    written.push(relPath);
  };

  await writeIfMissing('checkly.config.ts', STANDALONE_SCAFFOLDING.checklyConfig(projectName, logicalId));
  await writeIfMissing('checkly.private.config.ts', STANDALONE_SCAFFOLDING.checklyPrivateConfig(projectName, logicalId));
  await writeIfMissing('checkly.public.config.ts', STANDALONE_SCAFFOLDING.checklyPublicConfig(projectName, logicalId));
  await writeIfMissing('default_resources/alertChannels.ts', STANDALONE_SCAFFOLDING.alertChannels);
  await writeIfMissing('package.json', STANDALONE_SCAFFOLDING.packageJson(projectName));
  await writeIfMissing('README.md', STANDALONE_SCAFFOLDING.readme(projectName, sourceProjectName, counts));
  await writeIfMissing('variables/env-variables.json', '[]\n');
  await writeIfMissing('variables/secrets.json', '[]\n');

  const sourceCreateVars = path.join(sourceRoot, 'variables', 'create-variables.ts');
  const sourceDeleteVars = path.join(sourceRoot, 'variables', 'delete-variables.ts');
  if (existsSync(sourceCreateVars)) {
    await mkdir(path.join(destRoot, 'variables'), { recursive: true });
    await copyFile(sourceCreateVars, path.join(destRoot, 'variables', 'create-variables.ts'));
    written.push('variables/create-variables.ts');
  }
  if (existsSync(sourceDeleteVars)) {
    await copyFile(sourceDeleteVars, path.join(destRoot, 'variables', 'delete-variables.ts'));
    written.push('variables/delete-variables.ts');
  }

  const sourceUpdateMapping = path.join(sourceRoot, 'update-mapping.ts');
  if (existsSync(sourceUpdateMapping)) {
    await copyFile(sourceUpdateMapping, path.join(destRoot, 'update-mapping.ts'));
    written.push('update-mapping.ts');
  }

  await writeIfMissing('migration-mapping.csv', buildMappingCsvForIcmp(icmpTests));
  return written;
}

async function main(): Promise<void> {
  const sourceRoot = await getOutputRoot();
  const exportsDir = await getExportsDir();
  const INPUT_FILE = path.join(exportsDir, 'api-tests.json');

  const standaloneProjectName = process.env.CHECKLY_ICMP_PROJECT_NAME?.trim() || '';
  const standalone = standaloneProjectName.length > 0;
  const destRoot = standalone ? path.join('./checkly-migrated', standaloneProjectName) : sourceRoot;
  const OUTPUT_BASE = path.join(destRoot, '__checks__', 'icmp');
  const OUTPUT_DIR_PUBLIC = path.join(OUTPUT_BASE, 'public');
  const OUTPUT_DIR_PRIVATE = path.join(OUTPUT_BASE, 'private');

  console.log('='.repeat(60));
  console.log('Checkly ICMP Monitor Generator');
  console.log('='.repeat(60));
  console.log(standalone ? `Mode: standalone project (${destRoot})` : `Mode: inline (${destRoot})`);

  if (!existsSync(INPUT_FILE)) {
    console.log(`Skipping: input file not found: ${INPUT_FILE}`);
    return;
  }

  const data = JSON.parse(await readFile(INPUT_FILE, 'utf-8')) as ApiTestsFile;
  const icmpTests = data.tests.filter(t => t.subtype === 'icmp');
  if (icmpTests.length === 0) {
    console.log('No ICMP tests found in export.');
    return;
  }

  console.log(`Found ${icmpTests.length} ICMP test(s)`);
  const publicTests = icmpTests.filter(t => !hasPrivateLocations(t));
  const privateTests = icmpTests.filter(t => hasPrivateLocations(t));
  console.log(`  Public:  ${publicTests.length}`);
  console.log(`  Private: ${privateTests.length}`);

  if (publicTests.length > 0 && !existsSync(OUTPUT_DIR_PUBLIC)) await mkdir(OUTPUT_DIR_PUBLIC, { recursive: true });
  if (privateTests.length > 0 && !existsSync(OUTPUT_DIR_PRIVATE)) await mkdir(OUTPUT_DIR_PRIVATE, { recursive: true });

  let errorCount = 0;
  const publicFiles: GeneratedFile[] = [];
  const privateFiles: GeneratedFile[] = [];

  const writeAll = async (tests: DatadogIcmpTest[], dir: string, files: GeneratedFile[]) => {
    for (const test of tests) {
      try {
        const code = generateIcmpMonitorCode(test, { withAlertChannels: standalone });
        const filename = `${sanitizeFilename(test.name, test.public_id)}.check.ts`;
        await writeFile(path.join(dir, filename), code, 'utf-8');
        files.push({ name: test.name, filename });
      } catch (err) {
        errorCount++;
        console.error(`  ${test.public_id}: ${(err as Error).message}`);
      }
    }
  };

  await writeAll(publicTests, OUTPUT_DIR_PUBLIC, publicFiles);
  await writeAll(privateTests, OUTPUT_DIR_PRIVATE, privateFiles);

  if (publicFiles.length > 0) {
    await writeFile(path.join(OUTPUT_DIR_PUBLIC, 'index.ts'), generateIndexFile(publicFiles), 'utf-8');
  }
  if (privateFiles.length > 0) {
    await writeFile(path.join(OUTPUT_DIR_PRIVATE, 'index.ts'), generateIndexFile(privateFiles), 'utf-8');
  }

  if (standalone) {
    const sourceProjectName = path.basename(sourceRoot);
    const logicalId = standaloneProjectName.replace(/[^a-z0-9-]/gi, '-').toLowerCase();
    const written = await writeStandaloneScaffolding(
      destRoot,
      standaloneProjectName,
      logicalId,
      sourceRoot,
      sourceProjectName,
      { public: publicFiles.length, private: privateFiles.length },
      icmpTests,
    );
    console.log(`\nStandalone scaffolding: ${written.length} file(s)`);
  }

  console.log(`\nGenerated: ${publicFiles.length} public, ${privateFiles.length} private, ${errorCount} error(s)`);
  if (errorCount > 0) process.exit(1);
}

const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main().catch(err => {
    console.error('Error:', (err as Error).message);
    process.exit(1);
  });
}

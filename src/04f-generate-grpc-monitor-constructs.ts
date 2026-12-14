/**
 * Generates Checkly GrpcMonitor constructs from Datadog gRPC synthetic tests.
 *
 * Two output modes:
 *
 *   1) Inline (default) — writes gRPC files into the main migration project
 *      alongside api/tcp/dns/multi/browser/ssl/icmp checks at
 *      <outputRoot>/__checks__/grpc/{public,private}/.
 *
 *   2) Standalone project — set CHECKLY_GRPC_PROJECT_NAME=<slug>. Writes a
 *      fully self-contained Checkly project to ./checkly-migrated/<slug>/
 *      with its own configs, package.json, README, alertChannels,
 *      variables, and update-mapping script. Mirrors the 04b/04c/04d/04e
 *      layout.
 *
 * Datadog gRPC test → Checkly GrpcMonitor mapping:
 *   config.request.host                                   → request.url
 *   config.request.port                                   → request.port
 *   config.request.service (HEALTH mode)                  → grpcConfig.service
 *   config.request.method (BEHAVIOR mode)                 → grpcConfig.method
 *                                                           (triggers mode: 'BEHAVIOR')
 *   config.request.message (BEHAVIOR)                     → grpcConfig.message
 *   config.request.metadata (object)                      → grpcConfig.metadata ({key, value}[])
 *   config.request.callType === 'healthcheck'             → grpcConfig.mode = 'HEALTH'
 *   assertions[responseTime lessThan T]                   → maxResponseTime: T
 *                                                           + degraded = floor(T * 0.8)
 *   assertions[grpcHealthcheckStatus equals N]            → healthCheckStatus().equals(N)
 *                                                           (HEALTH mode only)
 *   assertions[grpcMetadata, property X, operator]        → responseMetadata(X).<op>(...)
 *   assertions[grpcProto, property X, operator]           → responseMessage(X).<op>(...)
 *   options.tick_every                                    → frequency
 *   options.retry                                         → retryStrategy (linear)
 *   options.monitor_priority                              → priority:P<n> tag
 *   status === 'live'                                     → activated: true
 *   locations / privateLocations                          → locations / privateLocations
 *
 * Not migrated (require manual review):
 *   - Proto file content (`compressedProtoFile`) — Checkly can take inline
 *     `.proto` text via grpcConfig.protoContent, but the DD field is a
 *     base64-compressed bundle. A WARNING comment is emitted so the operator
 *     can paste the .proto text in by hand.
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

interface DatadogGrpcTest {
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
      port?: number;
      service?: string;
      method?: string;
      message?: string;
      callType?: string;
      metadata?: Record<string, string>;
      compressedProtoFile?: string;
    };
    assertions?: DatadogAssertion[];
  };
  options?: {
    tick_every?: number;
    retry?: DatadogRetry;
    monitor_priority?: number;
  };
  message?: string;
  monitor_id?: number;
}

interface ApiTestsFile {
  exportedAt: string;
  site: string;
  count: number;
  tests: DatadogGrpcTest[];
}

interface GeneratedFile {
  name: string;
  filename: string;
}

interface GenerateOptions {
  withAlertChannels?: boolean;
}

/** Checkly GrpcMonitor.maxResponseTime caps at 180,000 ms. */
const CHECKLY_GRPC_MAX_RESPONSE_TIME = 180_000;

export function deriveResponseTimes(assertions: DatadogAssertion[] | undefined): {
  maxResponseTime?: number;
  degradedResponseTime?: number;
} {
  if (!assertions) return {};
  const assertion = assertions.find(
    a => a.type === 'responseTime' && (a.operator === 'lessThan' || a.operator === 'lessThanOrEqual'),
  );
  if (!assertion || typeof assertion.target !== 'number') return {};
  const max = Math.min(assertion.target, CHECKLY_GRPC_MAX_RESPONSE_TIME);
  const degraded = Math.max(1, Math.floor(max * 0.8));
  return { maxResponseTime: max, degradedResponseTime: degraded };
}

/**
 * Build the list of GrpcAssertionBuilder lines from Datadog's assertion array.
 * Returns one builder-call string per matched Datadog assertion.
 */
export function deriveAssertionLines(
  assertions: DatadogAssertion[] | undefined,
  mode: 'BEHAVIOR' | 'HEALTH',
): string[] {
  if (!assertions) return [];
  const lines: string[] = [];
  for (const a of assertions) {
    if (a.type === 'responseTime') continue; // Handled by maxResponseTime.
    if (a.type === 'grpcHealthcheckStatus' && mode === 'HEALTH') {
      const op = checklyOperator(a.operator);
      if (op && typeof a.target === 'number') {
        lines.push(`      GrpcAssertionBuilder.healthCheckStatus().${op}(${a.target}),`);
      }
      continue;
    }
    if (a.type === 'grpcMetadata') {
      const op = checklyOperator(a.operator);
      const property = a.property ?? '';
      if (op && property) {
        lines.push(`      GrpcAssertionBuilder.responseMetadata(${jsString(property)}).${op}(${tsValue(a.target)}),`);
      }
      continue;
    }
    if (a.type === 'grpcProto') {
      const op = checklyOperator(a.operator);
      const property = a.property ?? '';
      if (op) {
        const argument = property ? `${jsString(property)}` : '';
        lines.push(`      GrpcAssertionBuilder.responseMessage(${argument}).${op}(${tsValue(a.target)}),`);
      }
      continue;
    }
    if (a.type === 'statusCode') {
      const op = checklyOperator(a.operator);
      if (op && typeof a.target === 'number') {
        lines.push(`      GrpcAssertionBuilder.statusCode().${op}(${a.target}),`);
      }
      continue;
    }
  }
  return lines;
}

function checklyOperator(op: string): string | null {
  switch (op) {
    case 'is':
    case 'equals':
      return 'equals';
    case 'isNot':
    case 'notEquals':
      return 'notEquals';
    case 'lessThan':
      return 'lessThan';
    case 'lessThanOrEqual':
      return 'lessThanOrEqualTo';
    case 'moreThan':
    case 'greaterThan':
      return 'greaterThan';
    case 'contains':
      return 'contains';
    case 'doesNotContain':
    case 'notContains':
      return 'notContains';
    case 'isNotEmpty':
    case 'notEmpty':
      return 'notEmpty';
    default:
      return null;
  }
}

function jsString(value: string): string {
  return `"${escapeString(value)}"`;
}

function tsValue(value: number | string | undefined): string {
  if (value === undefined) return '""';
  if (typeof value === 'number') return `${value}`;
  return jsString(value);
}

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

export function generateGrpcMonitorCode(test: DatadogGrpcTest, opts: GenerateOptions = {}): string {
  const host = test.config?.request?.host;
  const port = test.config?.request?.port;
  if (!host || typeof port !== 'number') {
    throw new Error(`Missing host/port in gRPC test config (publicId=${test.public_id})`);
  }

  const logicalId = uniqueLogicalId('grpc', test.name, test.public_id);
  const processedTags = filterAndRemapTags(test.tags || []);
  processedTags.push(`migration_check_id:${test.public_id}`);
  const ptag = priorityTag(test.options?.monitor_priority);
  if (ptag) processedTags.push(ptag);

  // Mode inference: a method means BEHAVIOR; an explicit healthcheck callType
  // or a service-only configuration means HEALTH.
  const method = test.config?.request?.method;
  const callType = test.config?.request?.callType;
  const mode: 'BEHAVIOR' | 'HEALTH' =
    callType === 'healthcheck' ? 'HEALTH' : method ? 'BEHAVIOR' : 'HEALTH';

  const { maxResponseTime, degradedResponseTime } = deriveResponseTimes(test.config?.assertions);
  const assertionLines = deriveAssertionLines(test.config?.assertions, mode);
  const frequency = convertFrequency(test.options?.tick_every);
  const cleanLocations = normalizePublicChecklyLocations(test.locations || []);
  const privateLocations = test.privateLocations || [];
  const activated = (test.status || 'live') === 'live';

  const grpcConfigLines: string[] = [
    `      mode: '${mode}',`,
    `      tls: true,`,
  ];
  if (mode === 'BEHAVIOR' && method) {
    grpcConfigLines.push(`      method: ${jsString(method)},`);
    grpcConfigLines.push(`      serviceDefinition: 'REFLECTION',`);
    const msg = test.config?.request?.message;
    if (msg) grpcConfigLines.push(`      message: ${jsString(msg)},`);
  } else if (mode === 'HEALTH') {
    const service = test.config?.request?.service;
    if (service) grpcConfigLines.push(`      service: ${jsString(service)},`);
  }

  const metadata = test.config?.request?.metadata;
  if (metadata && Object.keys(metadata).length > 0) {
    const entries = Object.entries(metadata)
      .map(([k, v]) => `        { key: ${jsString(k)}, value: ${jsString(String(v))} },`)
      .join('\n');
    grpcConfigLines.push(`      metadata: [\n${entries}\n      ],`);
  }

  const warnings: string[] = [];
  if (test.config?.request?.compressedProtoFile) {
    warnings.push(
      `Source test ships a compressedProtoFile. Checkly expects grpcConfig.protoContent as inline .proto text — paste it in by hand and change serviceDefinition to 'PROTO_FILE'.`,
    );
  }

  const thresholdLines: string[] = [];
  if (degradedResponseTime !== undefined) {
    thresholdLines.push(`degradedResponseTime: ${degradedResponseTime},`);
  }
  if (maxResponseTime !== undefined) {
    thresholdLines.push(`maxResponseTime: ${maxResponseTime},`);
  }

  const alertChannelsImport = opts.withAlertChannels
    ? '\nimport { alertChannels } from "../../../default_resources/alertChannels";\n'
    : '';
  const alertChannelsProp = opts.withAlertChannels ? '  alertChannels,\n' : '';

  const assertionBlock = assertionLines.length > 0
    ? `    assertions: [\n${assertionLines.join('\n')}\n    ],`
    : `    assertions: [],`;

  return `/**
 * Migrated from Datadog Synthetic: ${test.public_id}
${warnings.map(w => ` * WARNING: ${w}`).join('\n')}${warnings.length > 0 ? '\n' : ''} */
import {
  GrpcMonitor,
  GrpcAssertionBuilder,
  Frequency,
  RetryStrategyBuilder,
} from "checkly/constructs";${alertChannelsImport}

new GrpcMonitor("${logicalId}", {
  name: "${escapeString(test.name)}",
  tags: ${JSON.stringify(processedTags)},
  request: {
    url: "${escapeString(host)}",
    port: ${port},
    grpcConfig: {
${grpcConfigLines.join('\n')}
    },
${assertionBlock}
  },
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
 * Auto-generated index file for all gRPC monitors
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

export function buildMappingCsvForGrpc(tests: DatadogGrpcTest[]): string {
  const header = 'datadog_public_id,datadog_name,checkly_logical_id,checkly_uuid,check_type,location_type,dd_locations,checkly_locations,filename';
  const rows: string[] = [header];
  for (const test of tests) {
    const filename = `${sanitizeFilename(test.name, test.public_id)}.check.ts`;
    const checklyId = uniqueLogicalId('grpc', test.name, test.public_id);
    const locationType = test.privateLocations && test.privateLocations.length > 0 ? 'private' : 'public';
    const ddLocs = csvEscapeField((test.originalLocations || []).join(';'));
    const checklyLocs = csvEscapeField([...(test.locations || []), ...(test.privateLocations || [])].join(';'));
    rows.push(`${test.public_id},${csvEscapeField(test.name)},${checklyId},FILL_AFTER_DEPLOY,grpc,${locationType},${ddLocs},${checklyLocs},${filename}`);
  }
  return rows.join('\n') + '\n';
}

const STANDALONE_SCAFFOLDING = {
  alertChannels: `import { EmailAlertChannel } from "checkly/constructs";

export const emailChannel = new EmailAlertChannel("email-channel-1", {
  address: "alerts@example.com",
});

export const alertChannels = [emailChannel];
`,
  checklyConfig: (projectName: string, logicalId: string) =>
    `import { defineConfig } from "checkly";

const config = defineConfig({
  projectName: \`${projectName} - all gRPC monitors\`,
  logicalId: \`${logicalId}\`,
  repoUrl: "",
  checks: {
    activated: true,
    muted: false,
    runtimeId: "2025.04",
    checkMatch: "__checks__/**/**/*.check.ts",
    ignoreDirectoriesMatch: [],
  },
  cli: { runLocation: "us-west-1" },
});

export default config;
`,
  checklyPrivateConfig: (projectName: string, logicalId: string) =>
    `import { defineConfig } from "checkly";

const config = defineConfig({
  projectName: \`${projectName} - private gRPC monitors\`,
  logicalId: \`${logicalId}-private\`,
  repoUrl: "",
  checks: {
    activated: true,
    muted: false,
    runtimeId: "2025.04",
    checkMatch: "__checks__/**/private/*.check.ts",
    ignoreDirectoriesMatch: [],
  },
  cli: { privateRunLocation: "some-private-location-slug" },
});

export default config;
`,
  checklyPublicConfig: (projectName: string, logicalId: string) =>
    `import { defineConfig } from "checkly";

const config = defineConfig({
  projectName: \`${projectName} - public gRPC monitors\`,
  logicalId: \`${logicalId}-public\`,
  repoUrl: "",
  checks: {
    activated: true,
    muted: false,
    runtimeId: "2025.04",
    checkMatch: "__checks__/**/public/*.check.ts",
    ignoreDirectoriesMatch: [],
  },
  cli: { runLocation: "us-west-1" },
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
    `# ${projectName} — Checkly gRPC Monitors

Standalone Checkly project with gRPC monitors migrated from Datadog Synthetic ${'`grpc`'} subtype tests, split out from the main migration (\`${sourceProjectName}\`).

- **Public gRPC monitors:** ${counts.public}
- **Private gRPC monitors:** ${counts.private}

See the main project's README.md for install / test / deploy steps.

## Resources

- [Checkly gRPC Monitor docs](https://www.checklyhq.com/docs/constructs/grpc-monitor/)
`,
};

export async function writeStandaloneScaffolding(
  destRoot: string,
  projectName: string,
  logicalId: string,
  sourceRoot: string,
  sourceProjectName: string,
  counts: { public: number; private: number },
  grpcTests: DatadogGrpcTest[],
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

  await writeIfMissing('migration-mapping.csv', buildMappingCsvForGrpc(grpcTests));
  return written;
}

async function main(): Promise<void> {
  const sourceRoot = await getOutputRoot();
  const exportsDir = await getExportsDir();
  const INPUT_FILE = path.join(exportsDir, 'api-tests.json');

  const standaloneProjectName = process.env.CHECKLY_GRPC_PROJECT_NAME?.trim() || '';
  const standalone = standaloneProjectName.length > 0;
  const destRoot = standalone ? path.join('./checkly-migrated', standaloneProjectName) : sourceRoot;
  const OUTPUT_BASE = path.join(destRoot, '__checks__', 'grpc');
  const OUTPUT_DIR_PUBLIC = path.join(OUTPUT_BASE, 'public');
  const OUTPUT_DIR_PRIVATE = path.join(OUTPUT_BASE, 'private');

  console.log('='.repeat(60));
  console.log('Checkly gRPC Monitor Generator');
  console.log('='.repeat(60));
  console.log(standalone ? `Mode: standalone project (${destRoot})` : `Mode: inline (${destRoot})`);

  if (!existsSync(INPUT_FILE)) {
    console.log(`Skipping: input file not found: ${INPUT_FILE}`);
    return;
  }

  const data = JSON.parse(await readFile(INPUT_FILE, 'utf-8')) as ApiTestsFile;
  const grpcTests = data.tests.filter(t => t.subtype === 'grpc');
  if (grpcTests.length === 0) {
    console.log('No gRPC tests found in export.');
    return;
  }

  console.log(`Found ${grpcTests.length} gRPC test(s)`);
  const publicTests = grpcTests.filter(t => !hasPrivateLocations(t));
  const privateTests = grpcTests.filter(t => hasPrivateLocations(t));
  console.log(`  Public:  ${publicTests.length}`);
  console.log(`  Private: ${privateTests.length}`);

  if (publicTests.length > 0 && !existsSync(OUTPUT_DIR_PUBLIC)) await mkdir(OUTPUT_DIR_PUBLIC, { recursive: true });
  if (privateTests.length > 0 && !existsSync(OUTPUT_DIR_PRIVATE)) await mkdir(OUTPUT_DIR_PRIVATE, { recursive: true });

  let errorCount = 0;
  const publicFiles: GeneratedFile[] = [];
  const privateFiles: GeneratedFile[] = [];

  const writeAll = async (tests: DatadogGrpcTest[], dir: string, files: GeneratedFile[]) => {
    for (const test of tests) {
      try {
        const code = generateGrpcMonitorCode(test, { withAlertChannels: standalone });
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
      grpcTests,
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

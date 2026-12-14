/**
 * Generates Checkly SslMonitor constructs from Datadog SSL synthetic tests.
 *
 * Two output modes:
 *
 *   1) Inline (default) — writes SSL files into the main migration project
 *      alongside api/tcp/dns/multi/browser checks at
 *      <outputRoot>/__checks__/ssl/{public,private}/.
 *
 *   2) Standalone project — set CHECKLY_SSL_PROJECT_NAME=<slug>. Writes a fully
 *      self-contained Checkly project to ./checkly-migrated/<slug>/ with its
 *      own configs, package.json, README, alertChannels, variables, and
 *      update-mapping script. Mirrors the 04b/04c TCP/DNS layout so SSL can
 *      be deployed independently of the rest of the migration.
 *
 * Datadog SSL test → Checkly SslMonitor mapping:
 *   config.request.host                                   → request.hostname
 *   config.request.port (default 443)                     → request.port
 *   config.request.servername                             → sslConfig.serverName
 *   config.assertions[certificate isInMoreThan N]         → sslConfig.alertDaysBeforeExpiry: N
 *                                                           + SslAssertionBuilder.certificate('daysUntilExpiry').greaterThan(N)
 *   config.assertions[responseTime lessThan T]            → maxResponseTime: T
 *                                                           (handshake deadline; degraded = floor(T * 0.8))
 *   options.accept_self_signed === true                   → sslConfig.skipChainValidation: true
 *                                                           (closest Checkly option; cert expiry + baseline still run)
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

interface DatadogSslTest {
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
      servername?: string;
    };
    assertions?: DatadogAssertion[];
  };
  options?: {
    tick_every?: number;
    retry?: DatadogRetry;
    monitor_priority?: number;
    accept_self_signed?: boolean;
    disable_cert_enforcement?: boolean;
    check_certificate_revocation?: boolean;
  };
  message?: string;
  monitor_id?: number;
}

interface ApiTestsFile {
  exportedAt: string;
  site: string;
  count: number;
  tests: DatadogSslTest[];
}

interface GeneratedFile {
  name: string;
  filename: string;
}

interface GenerateOptions {
  /** Include `alertChannels` import + property in the generated check file. */
  withAlertChannels?: boolean;
}

const CHECKLY_SSL_MAX_RESPONSE_TIME_LIMIT = 30000;
const CHECKLY_SSL_DEFAULT_PORT = 443;

/**
 * Derive maxResponseTime + degradedResponseTime from Datadog's responseTime assertion.
 * Datadog responseTime assertions are in milliseconds; Checkly SslMonitor's
 * maxResponseTime caps at 30,000 ms (per SslMonitor construct docs).
 */
export function deriveResponseTimes(assertions: DatadogAssertion[] | undefined): {
  maxResponseTime?: number;
  degradedResponseTime?: number;
} {
  if (!assertions) return {};
  const responseTimeAssertion = assertions.find(
    a => a.type === 'responseTime' && (a.operator === 'lessThan' || a.operator === 'lessThanOrEqual')
  );
  if (!responseTimeAssertion || typeof responseTimeAssertion.target !== 'number') {
    return {};
  }
  const max = Math.min(responseTimeAssertion.target, CHECKLY_SSL_MAX_RESPONSE_TIME_LIMIT);
  const degraded = Math.max(1, Math.floor(max * 0.8));
  return { maxResponseTime: max, degradedResponseTime: degraded };
}

/**
 * Pull the certificate-expiry days threshold from Datadog's certificate assertion.
 *
 * Datadog's shape: { type: 'certificate', operator: 'isInMoreThan', target: N }
 * meaning "certificate must expire in more than N days". That maps 1:1 to
 * Checkly's SslMonitor expiry controls:
 *   - sslConfig.alertDaysBeforeExpiry: N  (soft/degraded alert threshold)
 *   - SslAssertionBuilder.certificate('daysUntilExpiry').greaterThan(N)  (hard failure)
 *
 * Returns null when the source test has no certificate assertion (the generator
 * then falls back to Checkly's default alertDaysBeforeExpiry: 20 and emits no
 * hard expiry assertion).
 */
export function deriveCertExpiryDays(assertions: DatadogAssertion[] | undefined): number | null {
  if (!assertions) return null;
  const certAssertion = assertions.find(
    a => a.type === 'certificate' && (a.operator === 'isInMoreThan' || a.operator === 'moreThan')
  );
  if (!certAssertion || typeof certAssertion.target !== 'number') return null;
  if (certAssertion.target <= 0) return null;
  return Math.floor(certAssertion.target);
}

/**
 * Map Datadog retry options to a Checkly LinearRetryStrategy.
 * Datadog retry.interval is in milliseconds; Checkly baseBackoffSeconds is in seconds.
 */
export function generateRetryStrategy(retry: DatadogRetry | undefined): string {
  if (!retry || !retry.count) {
    return 'RetryStrategyBuilder.noRetries()';
  }
  const opts: string[] = [`maxRetries: ${retry.count}`];
  if (typeof retry.interval === 'number' && retry.interval > 0) {
    const baseBackoffSeconds = Math.max(1, Math.round(retry.interval / 1000));
    opts.push(`baseBackoffSeconds: ${baseBackoffSeconds}`);
  }
  return `RetryStrategyBuilder.linearStrategy({
    ${opts.join(',\n    ')},
  })`;
}

/**
 * Generate a single SslMonitor construct.
 */
export function generateSslMonitorCode(test: DatadogSslTest, opts: GenerateOptions = {}): string {
  const host = test.config?.request?.host;
  if (!host) {
    throw new Error(`Missing host in SSL test config (publicId=${test.public_id})`);
  }
  const port = typeof test.config?.request?.port === 'number'
    ? test.config.request.port
    : CHECKLY_SSL_DEFAULT_PORT;

  const logicalId = uniqueLogicalId('ssl', test.name, test.public_id);

  const processedTags = filterAndRemapTags(test.tags || []);
  processedTags.push(`migration_check_id:${test.public_id}`);
  const ptag = priorityTag(test.options?.monitor_priority);
  if (ptag) processedTags.push(ptag);

  const { maxResponseTime, degradedResponseTime } = deriveResponseTimes(test.config?.assertions);
  const expiryDays = deriveCertExpiryDays(test.config?.assertions);
  const serverName = test.config?.request?.servername;
  const skipChainValidation = test.options?.accept_self_signed === true;
  const frequency = convertFrequency(test.options?.tick_every);
  const cleanLocations = normalizePublicChecklyLocations(test.locations || []);
  const privateLocations = test.privateLocations || [];
  const activated = (test.status || 'live') === 'live';

  const sslConfigLines: string[] = [];
  if (expiryDays !== null) {
    sslConfigLines.push(`    alertDaysBeforeExpiry: ${expiryDays},`);
  }
  if (serverName) {
    sslConfigLines.push(`    serverName: "${escapeString(serverName)}",`);
  }
  if (skipChainValidation) {
    sslConfigLines.push(`    skipChainValidation: true, // Datadog options.accept_self_signed === true`);
  }

  const sslConfigBlock = sslConfigLines.length > 0
    ? `  sslConfig: {\n${sslConfigLines.join('\n')}\n  },\n`
    : '';

  const assertionsBody = expiryDays !== null
    ? `  assertions: [
    SslAssertionBuilder.certificate('daysUntilExpiry').greaterThan(${expiryDays}),
  ],`
    : `  assertions: [],`;

  const responseTimeLines: string[] = [];
  if (degradedResponseTime !== undefined) {
    responseTimeLines.push(`degradedResponseTime: ${degradedResponseTime},`);
  }
  if (maxResponseTime !== undefined) {
    responseTimeLines.push(`maxResponseTime: ${maxResponseTime},`);
  }

  const alertChannelsImport = opts.withAlertChannels
    ? '\nimport { alertChannels } from "../../../default_resources/alertChannels";\n'
    : '';
  const alertChannelsProp = opts.withAlertChannels ? '  alertChannels,\n' : '';

  const code = `/**
 * Migrated from Datadog Synthetic: ${test.public_id}
 */
import {
  SslMonitor,
  SslAssertionBuilder,
  Frequency,
  RetryStrategyBuilder,
} from "checkly/constructs";${alertChannelsImport}

new SslMonitor("${logicalId}", {
  name: "${escapeString(test.name)}",
  tags: ${JSON.stringify(processedTags)},
  request: {
    hostname: "${escapeString(host)}",
    port: ${port},
  },
${sslConfigBlock}${assertionsBody}
  frequency: Frequency.${frequency},
  locations: ${JSON.stringify(cleanLocations)},${privateLocations.length > 0 ? `\n  privateLocations: ${JSON.stringify(privateLocations)},` : ''}
${responseTimeLines.length > 0 ? '  ' + responseTimeLines.join('\n  ') + '\n' : ''}  activated: ${activated}, // Preserves paused status from Datadog (status !== 'live' -> activated: false)
  muted: false,
  retryStrategy: ${generateRetryStrategy(test.options?.retry)},
${alertChannelsProp}});
`;

  return code;
}

/**
 * Generate an index file that re-exports all checks in a directory.
 */
export function generateIndexFile(generatedFiles: GeneratedFile[]): string {
  const imports = generatedFiles.map(f => {
    const checkFilename = f.filename.replace('.ts', '');
    return `import "./${checkFilename}";`;
  });

  return `/**
 * Auto-generated index file for all SSL monitors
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

/**
 * Build a migration-mapping.csv from the SSL tests being processed. Schema
 * matches step 12's output so update-mapping.ts can consume either.
 */
export function buildMappingCsvForSsl(tests: DatadogSslTest[]): string {
  const header = 'datadog_public_id,datadog_name,checkly_logical_id,checkly_uuid,check_type,location_type,dd_locations,checkly_locations,filename';
  const rows: string[] = [header];
  for (const test of tests) {
    const filename = `${sanitizeFilename(test.name, test.public_id)}.check.ts`;
    const checklyId = uniqueLogicalId('ssl', test.name, test.public_id);
    const locationType = test.privateLocations && test.privateLocations.length > 0 ? 'private' : 'public';
    const ddLocs = csvEscapeField((test.originalLocations || []).join(';'));
    const checklyLocs = csvEscapeField([...(test.locations || []), ...(test.privateLocations || [])].join(';'));
    rows.push(`${test.public_id},${csvEscapeField(test.name)},${checklyId},FILL_AFTER_DEPLOY,ssl,${locationType},${ddLocs},${checklyLocs},${filename}`);
  }
  return rows.join('\n') + '\n';
}

const STANDALONE_SCAFFOLDING = {
  alertChannels: `import { EmailAlertChannel } from "checkly/constructs";

/**
 * Default Alert Channels for the SSL monitors project.
 *
 * Add your alert channels here and include them in the alertChannels array below.
 * Supported channel types:
 * - EmailAlertChannel
 * - SlackAlertChannel
 * - WebhookAlertChannel
 * - OpsgenieAlertChannel
 * - PagerdutyAlertChannel
 * - MSTeamsAlertChannel
 */

export const emailChannel = new EmailAlertChannel("email-channel-1", {
  address: "alerts@example.com",
});

export const alertChannels = [emailChannel];
`,

  checklyConfig: (projectName: string, logicalId: string) =>
    `import { defineConfig } from "checkly";

const config = defineConfig({
  projectName: \`${projectName} - all SSL monitors\`,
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
  projectName: \`${projectName} - private SSL monitors\`,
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
  projectName: \`${projectName} - public SSL monitors\`,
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
          // SslMonitor requires Checkly CLI 8.15.0+.
          checkly: '^8.15.0',
          'ts-node': '^10.9.2',
          typescript: '^5.9.3',
        },
      },
      null,
      2,
    )}\n`,

  readme: (projectName: string, sourceProjectName: string, counts: { public: number; private: number }) =>
    `# ${projectName} — Checkly SSL Monitors

This directory contains a **standalone Checkly project** with SSL monitors migrated from Datadog Synthetic ${'`ssl`'} subtype tests. It was split out from the main migration (\`${sourceProjectName}\`) so SSL can be deployed independently — useful when you don't want to re-deploy the rest of the migrated checks.

## Contents

- **Public SSL monitors:** ${counts.public}
- **Private SSL monitors:** ${counts.private}

## Directory Structure

\`\`\`
├── __checks__/
│   └── ssl/{public,private}/         # SslMonitor constructs
├── default_resources/
│   └── alertChannels.ts              # Alert channel configuration
├── variables/
│   ├── env-variables.json            # (empty — SSL monitors don't use variables)
│   ├── secrets.json                  # (empty — SSL monitors don't use secrets)
│   ├── create-variables.ts           # Variable importer (no-op for SSL)
│   └── delete-variables.ts           # Variable remover (no-op for SSL)
├── checkly.config.ts                 # All checks config
├── checkly.private.config.ts         # Private checks only config
├── checkly.public.config.ts          # Public checks only config
├── package.json                      # Project scripts
├── migration-mapping.csv             # Datadog-to-Checkly ID mapping (SSL only)
└── update-mapping.ts                 # Post-deploy script to backfill Checkly UUIDs
\`\`\`

## Deployment

### 1. Create Private Locations

If any SSL monitors target a private location, create the corresponding location in Checkly first. The slug is in each \`.check.ts\` file's \`privateLocations\` array.

### 2. Configure Alert Channels (optional)

Edit \`default_resources/alertChannels.ts\` to set up notifications. The placeholder is an email channel.

### 3. Authenticate

\`\`\`bash
npm install -g checkly
npx checkly login
\`\`\`

Or set \`CHECKLY_API_KEY\` and \`CHECKLY_ACCOUNT_ID\`.

### 4. Test (dry run)

\`\`\`bash
npm run test:public    # only if there are public SSL monitors
npm run test:private
\`\`\`

### 5. Deploy

\`\`\`bash
npm run deploy:public  # only if there are public SSL monitors
npm run deploy:private
\`\`\`

Deploying here creates a **separate Checkly project** from the main migration, so the other migrated checks are not touched.

### 6. Backfill Checkly UUIDs (optional)

\`\`\`bash
npm run update-mapping
\`\`\`

Populates the \`checkly_uuid\` column in \`migration-mapping.csv\`.

## Resources

- [Checkly SSL Monitor docs](https://www.checklyhq.com/docs/constructs/ssl-monitor/)
- [Checkly CLI Reference](https://www.checklyhq.com/docs/cli/)
`,
};

/**
 * Write the full standalone-project scaffolding into destRoot.
 * Returns the list of files written for logging.
 */
export async function writeStandaloneScaffolding(
  destRoot: string,
  projectName: string,
  logicalId: string,
  sourceRoot: string,
  sourceProjectName: string,
  counts: { public: number; private: number },
  sslTests: DatadogSslTest[],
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

  await writeIfMissing('migration-mapping.csv', buildMappingCsvForSsl(sslTests));

  return written;
}

async function main(): Promise<void> {
  const sourceRoot = await getOutputRoot();
  const exportsDir = await getExportsDir();
  const INPUT_FILE = path.join(exportsDir, 'api-tests.json');

  const standaloneProjectName = process.env.CHECKLY_SSL_PROJECT_NAME?.trim() || '';
  const standalone = standaloneProjectName.length > 0;
  const destRoot = standalone
    ? path.join('./checkly-migrated', standaloneProjectName)
    : sourceRoot;
  const OUTPUT_BASE = path.join(destRoot, '__checks__', 'ssl');
  const OUTPUT_DIR_PUBLIC = path.join(OUTPUT_BASE, 'public');
  const OUTPUT_DIR_PRIVATE = path.join(OUTPUT_BASE, 'private');

  console.log('='.repeat(60));
  console.log('Checkly SSL Monitor Generator');
  console.log('='.repeat(60));
  if (standalone) {
    console.log(`Mode: standalone project`);
    console.log(`Source migration: ${sourceRoot}`);
    console.log(`Destination project: ${destRoot}`);
  } else {
    console.log(`Mode: inline (SSL files added to source migration project)`);
    console.log(`Output root: ${destRoot}`);
  }

  if (!existsSync(INPUT_FILE)) {
    console.log(`\nSkipping: Input file not found: ${INPUT_FILE}`);
    console.log('Run "npm run export" first.');
    return;
  }

  const data = JSON.parse(await readFile(INPUT_FILE, 'utf-8')) as ApiTestsFile;
  const sslTests = data.tests.filter(t => t.subtype === 'ssl');

  if (sslTests.length === 0) {
    console.log('\nNo SSL tests found in export. Nothing to generate.');
    return;
  }

  console.log(`\nFound ${sslTests.length} SSL test(s) to convert`);

  const publicTests = sslTests.filter(t => !hasPrivateLocations(t));
  const privateTests = sslTests.filter(t => hasPrivateLocations(t));

  console.log(`  - Public location SSL monitors: ${publicTests.length}`);
  console.log(`  - Private location SSL monitors: ${privateTests.length}`);

  if (publicTests.length > 0 && !existsSync(OUTPUT_DIR_PUBLIC)) {
    await mkdir(OUTPUT_DIR_PUBLIC, { recursive: true });
  }
  if (privateTests.length > 0 && !existsSync(OUTPUT_DIR_PRIVATE)) {
    await mkdir(OUTPUT_DIR_PRIVATE, { recursive: true });
  }

  let errorCount = 0;
  const publicFiles: GeneratedFile[] = [];
  const privateFiles: GeneratedFile[] = [];

  const writeAll = async (tests: DatadogSslTest[], dir: string, files: GeneratedFile[]) => {
    for (const test of tests) {
      try {
        const code = generateSslMonitorCode(test, { withAlertChannels: standalone });
        const filename = `${sanitizeFilename(test.name, test.public_id)}.check.ts`;
        const filepath = path.join(dir, filename);
        await writeFile(filepath, code, 'utf-8');
        files.push({ name: test.name, filename });
      } catch (err) {
        console.error(`  Error generating ${test.public_id}: ${(err as Error).message}`);
        errorCount++;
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
      sslTests,
    );
    console.log(`\nStandalone scaffolding written: ${written.length} file(s)`);
    for (const f of written) console.log(`  - ${f}`);
  }

  console.log('\n' + '='.repeat(60));
  console.log('Generation Summary');
  console.log('='.repeat(60));
  console.log(`  Public SSL monitors generated: ${publicFiles.length} → ${OUTPUT_DIR_PUBLIC}`);
  console.log(`  Private SSL monitors generated: ${privateFiles.length} → ${OUTPUT_DIR_PRIVATE}`);
  console.log(`  Errors: ${errorCount}`);

  if (errorCount > 0) process.exit(1);
}

// ESM main-guard: only run if this file is the direct entry point
const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main().catch(err => {
    console.error('Error:', (err as Error).message);
    process.exit(1);
  });
}

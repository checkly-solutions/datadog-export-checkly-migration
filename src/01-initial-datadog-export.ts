/**
 * Datadog Synthetics & Global Variables Export Tool
 *
 * Exports all synthetics (API & Browser tests), global variables, and private locations
 * from a Datadog account for migration to Checkly.
 *
 * Required Environment Variables:
 *   DD_API_KEY  - Datadog API key
 *   DD_APP_KEY  - Datadog Application key
 *
 * Optional Environment Variables:
 *   DD_SITE             - Datadog site/region (default: datadoghq.com)
 *                         Options: datadoghq.com, us3.datadoghq.com, us5.datadoghq.com,
 *                                  datadoghq.eu, ap1.datadoghq.com, ddog-gov.com
 *   DD_TAGS_TO_MIGRATE  - Comma-separated list of Datadog tags to filter by (e.g. "env:prod,NCP")
 *                         When set, only tests matching ANY of the specified tags are exported.
 *                         Tag matching is case-insensitive. When unset, all tests are exported.
 */

import 'dotenv/config';
import { writeFile, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { deriveChecklySlugFromDatadogPrivateLocation } from './shared/utils.ts';
import { getOutputRoot, getExportsDir } from './shared/output-config.ts';
import { auditChecklyTypes, logAuditResult } from './shared/checkly-types-check.ts';

// Configuration
const DD_API_KEY = process.env.DD_API_KEY;
const DD_APP_KEY = process.env.DD_APP_KEY;
const DD_SITE = process.env.DD_SITE || 'datadoghq.com';
const DD_TAGS_TO_MIGRATE = process.env.DD_TAGS_TO_MIGRATE?.trim() || '';
const BASE_URL = `https://api.${DD_SITE}/api/v1`;
let OUTPUT_DIR = '';

interface DatadogTest {
  public_id: string;
  name: string;
  type: string;
  status?: string;
  tags?: string[];
  locations?: string[];
  config?: Record<string, unknown>;
  options?: Record<string, unknown>;
  message?: string;
  monitor_id?: number;
  created_at?: string;
  modified_at?: string;
  creator?: Record<string, unknown>;
  subtype?: string;
}

interface DatadogVariable {
  name: string;
  value?: {
    value?: string;
    secure?: boolean;
  };
}

interface DatadogLocation {
  id: string;
  name: string;
}

interface ExtractedLocation {
  id: string;
  type: 'public' | 'private';
  original: string;
  checklyLocation?: string;
}

interface TransformedTest extends Omit<DatadogTest, 'locations'> {
  locations: string[];           // Mapped public Checkly locations
  privateLocations: string[];    // Checkly private location slugs (derived from pl:xxx)
  originalLocations: string[];   // Original Datadog locations for reference
}

interface PrivateLocationInfo {
  datadogId: string;
  checklySlug: string;
  name?: string;
  usageCount: number;
  source: 'api' | 'test' | 'both';
}

// Datadog to Checkly public location mapping
const PUBLIC_LOCATION_MAP: Record<string, string> = {
  // AWS locations (with prefix)
  'aws:us-east-1': 'us-east-1',
  'aws:us-east-2': 'us-east-2',
  'aws:us-west-1': 'us-west-1',
  'aws:us-west-2': 'us-west-2',
  'aws:eu-central-1': 'eu-central-1',
  'aws:eu-west-1': 'eu-west-1',
  'aws:eu-west-2': 'eu-west-2',
  'aws:eu-west-3': 'eu-west-3',
  'aws:eu-north-1': 'eu-north-1',
  'aws:eu-south-1': 'eu-south-1',
  'aws:ap-northeast-1': 'ap-northeast-1',
  'aws:ap-northeast-2': 'ap-northeast-2',
  'aws:ap-northeast-3': 'ap-northeast-3',
  'aws:ap-southeast-1': 'ap-southeast-1',
  'aws:ap-southeast-2': 'ap-southeast-2',
  'aws:ap-southeast-3': 'ap-southeast-3',
  'aws:ap-south-1': 'ap-south-1',
  'aws:ap-east-1': 'ap-east-1',
  'aws:sa-east-1': 'sa-east-1',
  'aws:ca-central-1': 'ca-central-1',
  'aws:af-south-1': 'af-south-1',
  'aws:me-south-1': 'me-south-1',

  // Azure locations - mapped to nearest AWS regions
  'azure:eastus': 'us-east-1',
  'azure:eastus2': 'us-east-2',
  'azure:westus': 'us-west-1',
  'azure:westus2': 'us-west-2',
  'azure:centralus': 'us-east-2',
  'azure:northcentralus': 'us-east-2',
  'azure:southcentralus': 'us-east-2',
  'azure:westeurope': 'eu-west-1',
  'azure:northeurope': 'eu-west-1',
  'azure:uksouth': 'eu-west-2',
  'azure:ukwest': 'eu-west-2',
  'azure:germanywestcentral': 'eu-central-1',
  'azure:francecentral': 'eu-west-3',
  'azure:swedencentral': 'eu-north-1',
  'azure:norwayeast': 'eu-north-1',
  'azure:japaneast': 'ap-northeast-1',
  'azure:japanwest': 'ap-northeast-1',
  'azure:koreacentral': 'ap-northeast-2',
  'azure:koreasouth': 'ap-northeast-2',
  'azure:southeastasia': 'ap-southeast-1',
  'azure:australiaeast': 'ap-southeast-2',
  'azure:australiasoutheast': 'ap-southeast-2',
  'azure:centralindia': 'ap-south-1',
  'azure:southindia': 'ap-south-1',
  'azure:eastasia': 'ap-east-1',
  'azure:brazilsouth': 'sa-east-1',
  'azure:canadacentral': 'ca-central-1',
  'azure:canadaeast': 'ca-central-1',
  'azure:southafricanorth': 'af-south-1',
  'azure:uaenorth': 'me-south-1',

  // GCP locations - mapped to nearest AWS regions
  'gcp:us-east4': 'us-east-1',
  'gcp:us-east1': 'us-east-1',
  'gcp:us-central1': 'us-east-2',
  'gcp:us-west1': 'us-west-1',
  'gcp:us-west2': 'us-west-2',
  'gcp:us-west3': 'us-west-2',
  'gcp:us-west4': 'us-west-2',
  'gcp:us-south1': 'us-east-2',
  'gcp:europe-west1': 'eu-west-1',
  'gcp:europe-west2': 'eu-west-2',
  'gcp:europe-west3': 'eu-central-1',
  'gcp:europe-west4': 'eu-west-1',
  'gcp:europe-west6': 'eu-central-1',
  'gcp:europe-north1': 'eu-north-1',
  'gcp:asia-northeast1': 'ap-northeast-1',
  'gcp:asia-northeast2': 'ap-northeast-1',
  'gcp:asia-northeast3': 'ap-northeast-2',
  'gcp:asia-southeast1': 'ap-southeast-1',
  'gcp:asia-southeast2': 'ap-southeast-1',
  'gcp:asia-east1': 'ap-east-1',
  'gcp:asia-east2': 'ap-east-1',
  'gcp:asia-south1': 'ap-south-1',
  'gcp:australia-southeast1': 'ap-southeast-2',
  'gcp:australia-southeast2': 'ap-southeast-2',
  'gcp:southamerica-east1': 'sa-east-1',
  'gcp:northamerica-northeast1': 'ca-central-1',
  'gcp:northamerica-northeast2': 'ca-central-1',
};

// Validate required environment variables
function validateConfig(): void {
  const missing: string[] = [];
  if (!DD_API_KEY) missing.push('DD_API_KEY');
  if (!DD_APP_KEY) missing.push('DD_APP_KEY');

  if (missing.length > 0) {
    console.error('Missing required environment variables:', missing.join(', '));
    console.error('\nRequired:');
    console.error('  DD_API_KEY  - Your Datadog API key');
    console.error('  DD_APP_KEY  - Your Datadog Application key');
    console.error('\nOptional:');
    console.error('  DD_SITE     - Datadog site (default: datadoghq.com)');
    console.error('\nDatadog Sites:');
    console.error('  US1 (default): datadoghq.com');
    console.error('  US3:           us3.datadoghq.com');
    console.error('  US5:           us5.datadoghq.com');
    console.error('  EU1:           datadoghq.eu');
    console.error('  AP1:           ap1.datadoghq.com');
    console.error('  US1-FED:       ddog-gov.com');
    process.exit(1);
  }
}

// HTTP headers for Datadog API
function getHeaders(): Record<string, string> {
  return {
    'DD-API-KEY': DD_API_KEY!,
    'DD-APPLICATION-KEY': DD_APP_KEY!,
    'Content-Type': 'application/json',
  };
}

// Generic API request function with error handling
async function apiRequest<T>(endpoint: string): Promise<T> {
  const url = `${BASE_URL}${endpoint}`;
  console.log(`  Fetching: ${endpoint}`);

  const response = await fetch(url, {
    method: 'GET',
    headers: getHeaders(),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`API request failed: ${response.status} ${response.statusText}\n${errorText}`);
  }

  return response.json() as Promise<T>;
}

// Fetch all synthetics tests (list only)
async function fetchSyntheticsList(): Promise<DatadogTest[]> {
  console.log('\nFetching synthetics list...');
  const data = await apiRequest<{ tests?: DatadogTest[] }>('/synthetics/tests');
  return data.tests || [];
}

// Filter tests by tags (OR logic — a test needs at least one matching tag)
function filterTestsByTags(tests: DatadogTest[], tagsEnv: string): { filtered: DatadogTest[]; tags: string[] } {
  if (!tagsEnv) return { filtered: tests, tags: [] };

  const tags = tagsEnv.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
  if (tags.length === 0) return { filtered: tests, tags: [] };

  const filtered = tests.filter(test => {
    const testTags = (test.tags || []).map(t => t.toLowerCase());
    return tags.some(tag => testTags.includes(tag));
  });

  return { filtered, tags };
}

// Extract all global variable names referenced by a set of tests
function extractReferencedVariableNames(tests: DatadogTest[]): Set<string> {
  const varNames = new Set<string>();
  const pattern = /\{\{\s*(\w+)\s*\}\}/g;

  for (const test of tests) {
    // Scan the entire test JSON for {{ VAR_NAME }} references
    const jsonStr = JSON.stringify(test);
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(jsonStr)) !== null) {
      varNames.add(match[1]);
    }
  }

  return varNames;
}

// Fetch detailed configuration for an API test
async function fetchApiTestDetails(publicId: string): Promise<DatadogTest> {
  return apiRequest<DatadogTest>(`/synthetics/tests/api/${publicId}`);
}

// Fetch detailed configuration for a Browser test
async function fetchBrowserTestDetails(publicId: string): Promise<DatadogTest> {
  return apiRequest<DatadogTest>(`/synthetics/tests/browser/${publicId}`);
}

// Fetch all global variables
async function fetchGlobalVariables(): Promise<DatadogVariable[]> {
  console.log('\nFetching global variables...');
  const data = await apiRequest<{ variables?: DatadogVariable[] }>('/synthetics/variables');
  return data.variables || [];
}

// Fetch private locations from API
async function fetchPrivateLocations(): Promise<DatadogLocation[]> {
  console.log('\nFetching private locations from API...');
  try {
    const data = await apiRequest<{ locations?: DatadogLocation[] }>('/synthetics/private-locations');
    return data.locations || [];
  } catch (error) {
    console.log('  Note: Could not fetch private locations API (may not have permission)');
    return [];
  }
}

/**
 * Extract and classify all locations from tests
 * Private locations start with "pl:"
 * Public locations are everything else (aws:, azure:, gcp:, etc.)
 */
function extractLocationsFromTests(tests: DatadogTest[]): {
  publicLocations: ExtractedLocation[];
  privateLocations: ExtractedLocation[];
  unmappedLocations: string[];
} {
  const publicLocationsMap = new Map<string, ExtractedLocation>();
  const privateLocationsMap = new Map<string, ExtractedLocation>();
  const unmappedLocations = new Set<string>();

  for (const test of tests) {
    for (const loc of test.locations || []) {
      if (loc.startsWith('pl:')) {
        // Private location
        if (!privateLocationsMap.has(loc)) {
          privateLocationsMap.set(loc, {
            id: loc,
            type: 'private',
            original: loc,
          });
        }
      } else {
        // Public location
        const checklyLocation = PUBLIC_LOCATION_MAP[loc];
        if (!publicLocationsMap.has(loc)) {
          publicLocationsMap.set(loc, {
            id: loc,
            type: 'public',
            original: loc,
            checklyLocation: checklyLocation,
          });
        }
        if (!checklyLocation) {
          unmappedLocations.add(loc);
        }
      }
    }
  }

  return {
    publicLocations: Array.from(publicLocationsMap.values()),
    privateLocations: Array.from(privateLocationsMap.values()),
    unmappedLocations: Array.from(unmappedLocations),
  };
}

/**
 * Transform a test's locations into separated public/private arrays
 * - locations: mapped Checkly public location IDs
 * - privateLocations: Checkly slugs (derived from Datadog pl:xxx format)
 * - originalLocations: original Datadog location strings for reference
 *
 * @param privateLocationSlugMap - Map of Datadog ID to Checkly slug
 * @param privateLocationUsage - Map to track usage counts (will be mutated)
 */
export function transformTestLocations(
  test: DatadogTest,
  privateLocationSlugMap: Map<string, string>,
  privateLocationUsage: Map<string, number>
): TransformedTest {
  const originalLocations = test.locations || [];
  const locations: string[] = [];
  const privateLocations: string[] = [];

  for (const loc of originalLocations) {
    if (loc.startsWith('pl:')) {
      // Use the Checkly slug instead of Datadog ID
      const slug = privateLocationSlugMap.get(loc) || deriveChecklySlugFromDatadogPrivateLocation(loc);
      privateLocations.push(slug);

      // Track usage count
      privateLocationUsage.set(loc, (privateLocationUsage.get(loc) || 0) + 1);
    } else {
      const mapped = PUBLIC_LOCATION_MAP[loc];
      if (mapped) {
        locations.push(mapped);
      } else {
        // Keep unmapped locations as-is (will be flagged in unmapped report)
        locations.push(loc);
      }
    }
  }

  // Remove original locations and add transformed ones
  const { locations: _removed, ...testWithoutLocations } = test;

  return {
    ...testWithoutLocations,
    locations,
    privateLocations,
    originalLocations,
  };
}

// Fetch detailed configs for all tests of a given type
async function fetchDetailedConfigs(tests: DatadogTest[], type: string): Promise<DatadogTest[]> {
  const filteredTests = tests.filter(t => t.type === type);
  console.log(`\nFetching detailed configs for ${filteredTests.length} ${type} tests...`);

  const detailed: DatadogTest[] = [];
  for (const test of filteredTests) {
    try {
      const fetchFn = type === 'browser' ? fetchBrowserTestDetails : fetchApiTestDetails;
      const details = await fetchFn(test.public_id);
      detailed.push(details);
    } catch (error) {
      console.error(`  Error fetching ${test.public_id}: ${(error as Error).message}`);
      // Include the basic info even if detailed fetch fails
      detailed.push({ ...test, _fetchError: (error as Error).message } as DatadogTest & { _fetchError: string });
    }
  }

  return detailed;
}

/**
 * Extract playSubTest references from a test's steps.
 */
function extractSubtestIds(test: DatadogTest): string[] {
  const steps = (test as unknown as Record<string, unknown>).steps as Array<{ type: string; params?: { subtestPublicId?: string } }> | undefined;
  if (!steps) return [];
  return steps
    .filter(s => s.type === 'playSubTest' && s.params?.subtestPublicId)
    .map(s => s.params!.subtestPublicId!);
}

/**
 * Queue-based browser test fetcher that auto-resolves subtest dependencies.
 *
 * Starts with the tag-matched browser tests, fetches their details, then
 * discovers and fetches any referenced subtests. Each subtest is only
 * fetched once, even if referenced by many parents. Handles nested subtests.
 *
 * Returns { tests, subtests } — subtests are marked with isSubtest and referencedBy.
 */
async function fetchBrowserTestsWithSubtests(
  tests: DatadogTest[]
): Promise<{ tests: DatadogTest[]; subtests: DatadogTest[] }> {
  const browserTests = tests.filter(t => t.type === 'browser');
  console.log(`\nFetching detailed configs for ${browserTests.length} browser tests (with subtest resolution)...`);

  const fetched = new Map<string, DatadogTest>(); // id -> detailed test
  const subtestMeta = new Map<string, Set<string>>(); // subtestId -> set of parent ids
  const queue: string[] = browserTests.map(t => t.public_id);
  const queued = new Set<string>(queue);

  while (queue.length > 0) {
    const id = queue.shift()!;
    try {
      const details = await fetchBrowserTestDetails(id);
      fetched.set(id, details);

      // Discover subtests referenced by this test
      const subtestIds = extractSubtestIds(details);
      for (const subId of subtestIds) {
        // Track parent relationship
        if (!subtestMeta.has(subId)) subtestMeta.set(subId, new Set());
        subtestMeta.get(subId)!.add(id);

        // Enqueue if not already fetched or queued
        if (!queued.has(subId)) {
          console.log(`  Discovered subtest: ${subId} (referenced by ${details.name || id})`);
          queue.push(subId);
          queued.add(subId);
        }
      }
    } catch (error) {
      console.error(`  Error fetching ${id}: ${(error as Error).message}`);
      const basic = browserTests.find(t => t.public_id === id);
      if (basic) {
        fetched.set(id, { ...basic, _fetchError: (error as Error).message } as DatadogTest & { _fetchError: string });
      }
    }
  }

  // Separate primary tests from subtests
  const primaryIds = new Set(browserTests.map(t => t.public_id));
  const primaryTests: DatadogTest[] = [];
  const subtests: DatadogTest[] = [];

  for (const [id, test] of Array.from(fetched.entries())) {
    if (primaryIds.has(id)) {
      primaryTests.push(test);
    } else {
      // Annotate subtest with metadata
      (test as unknown as Record<string, unknown>).isSubtest = true;
      (test as unknown as Record<string, unknown>).referencedBy = Array.from(subtestMeta.get(id) || []);
      subtests.push(test);
    }
  }

  if (subtests.length > 0) {
    console.log(`  Resolved ${subtests.length} subtest(s) referenced by exported tests`);
  }

  return { tests: primaryTests, subtests };
}

// Write data to JSON file
async function writeJsonFile(filename: string, data: unknown): Promise<void> {
  const filepath = path.join(OUTPUT_DIR, filename);
  await writeFile(filepath, JSON.stringify(data, null, 2), 'utf-8');
  console.log(`  Written: ${filepath}`);
}

// Main export function
async function main(): Promise<void> {
  // Resolve account name early so it's available for all subsequent pipeline steps
  const outputRoot = await getOutputRoot();
  OUTPUT_DIR = await getExportsDir();
  console.log(`Output will be written to: ${outputRoot}`);

  console.log('='.repeat(60));
  console.log('Datadog Synthetics Export Tool');
  console.log('='.repeat(60));
  console.log(`\nSite: ${DD_SITE}`);
  console.log(`API Base URL: ${BASE_URL}`);

  // Passive check against Checkly's live docs — warns if Checkly ships a
  // construct this migrator does not know about (never fatal, never blocks).
  const audit = await auditChecklyTypes();
  logAuditResult(audit);

  validateConfig();

  // Create output directory
  if (!existsSync(OUTPUT_DIR)) {
    await mkdir(OUTPUT_DIR, { recursive: true });
  }

  try {
    // Fetch all synthetics (basic list)
    const allTestsRaw = await fetchSyntheticsList();
    console.log(`Found ${allTestsRaw.length} total synthetics`);

    // Apply tag filter if DD_TAGS_TO_MIGRATE is set
    const { filtered: allTests, tags: activeTags } = filterTestsByTags(allTestsRaw, DD_TAGS_TO_MIGRATE);
    if (activeTags.length > 0) {
      console.log(`\nTag filter active: [${activeTags.join(', ')}]`);
      console.log(`  Matched ${allTests.length} of ${allTestsRaw.length} tests`);
    }

    // Separate by type
    const apiTests = allTests.filter(t => t.type === 'api');
    const browserTests = allTests.filter(t => t.type === 'browser');

    console.log(`  - API tests: ${apiTests.length}`);
    console.log(`  - Browser tests: ${browserTests.length}`);

    // Fetch detailed configurations
    const apiTestsDetailed = await fetchDetailedConfigs(allTests, 'api');
    const { tests: browserTestsDetailed, subtests: browserSubtests } =
      await fetchBrowserTestsWithSubtests(allTests);

    // Combine all detailed tests for location and variable analysis
    const allDetailedTests = [...apiTestsDetailed, ...browserTestsDetailed, ...browserSubtests];

    // Fetch global variables and filter to only those referenced by filtered tests
    const allGlobalVariables = await fetchGlobalVariables();
    let globalVariables: DatadogVariable[];
    if (activeTags.length > 0) {
      const referencedVars = extractReferencedVariableNames(allDetailedTests);
      globalVariables = allGlobalVariables.filter(v => referencedVars.has(v.name));
      console.log(`Found ${allGlobalVariables.length} global variables, ${globalVariables.length} referenced by filtered tests`);
    } else {
      globalVariables = allGlobalVariables;
      console.log(`Found ${globalVariables.length} global variables`);
    }

    // Fetch private locations from API
    const apiPrivateLocations = await fetchPrivateLocations();
    console.log(`Found ${apiPrivateLocations.length} private locations from API`);
    const extractedLocations = extractLocationsFromTests(allDetailedTests);

    console.log('\nLocation analysis:');
    console.log(`  - Public locations found in tests: ${extractedLocations.publicLocations.length}`);
    console.log(`  - Private locations found in tests: ${extractedLocations.privateLocations.length}`);
    if (extractedLocations.unmappedLocations.length > 0) {
      console.log(`  - Unmapped locations (need review): ${extractedLocations.unmappedLocations.length}`);
    }

    // Merge API private locations with extracted ones and derive Checkly slugs
    const allPrivateLocationIds = new Set<string>();
    const mergedPrivateLocations: PrivateLocationInfo[] = [];
    const privateLocationSlugMap = new Map<string, string>(); // Datadog ID -> Checkly slug
    const privateLocationUsage = new Map<string, number>(); // Datadog ID -> usage count

    // Add from API first
    for (const loc of apiPrivateLocations) {
      allPrivateLocationIds.add(loc.id);
      const checklySlug = deriveChecklySlugFromDatadogPrivateLocation(loc.id);
      privateLocationSlugMap.set(loc.id, checklySlug);
      mergedPrivateLocations.push({
        datadogId: loc.id,
        checklySlug,
        name: loc.name,
        usageCount: 0, // Will be updated during transformation
        source: 'api',
      });
    }

    // Add from tests (merge if already exists)
    for (const loc of extractedLocations.privateLocations) {
      if (allPrivateLocationIds.has(loc.id)) {
        // Update source to 'both'
        const existing = mergedPrivateLocations.find(l => l.datadogId === loc.id);
        if (existing) {
          existing.source = 'both';
        }
      } else {
        allPrivateLocationIds.add(loc.id);
        const checklySlug = deriveChecklySlugFromDatadogPrivateLocation(loc.id);
        privateLocationSlugMap.set(loc.id, checklySlug);
        mergedPrivateLocations.push({
          datadogId: loc.id,
          checklySlug,
          usageCount: 0, // Will be updated during transformation
          source: 'test',
        });
      }
    }

    console.log(`  - Total unique private locations: ${mergedPrivateLocations.length}`);

    // Transform test locations (separate public/private, map to Checkly slugs)
    console.log('\nTransforming test locations...');
    const transformedApiTests = apiTestsDetailed.map(test =>
      transformTestLocations(test, privateLocationSlugMap, privateLocationUsage)
    );
    const transformedBrowserTests = browserTestsDetailed.map(test =>
      transformTestLocations(test, privateLocationSlugMap, privateLocationUsage)
    );
    const transformedBrowserSubtests = browserSubtests.map(test =>
      transformTestLocations(test, privateLocationSlugMap, privateLocationUsage)
    );

    // Update usage counts in mergedPrivateLocations
    for (const loc of mergedPrivateLocations) {
      loc.usageCount = privateLocationUsage.get(loc.datadogId) || 0;
    }

    // When tag filtering is active, only keep private locations actually used by filtered tests
    if (activeTags.length > 0) {
      const beforeCount = mergedPrivateLocations.length;
      const usedOnly = mergedPrivateLocations.filter(loc => loc.usageCount > 0);
      mergedPrivateLocations.length = 0;
      mergedPrivateLocations.push(...usedOnly);
      if (beforeCount !== mergedPrivateLocations.length) {
        console.log(`  Filtered private locations: ${mergedPrivateLocations.length} of ${beforeCount} used by tagged tests`);
      }
    }

    // Sort by usage count (highest first) for easier prioritization
    mergedPrivateLocations.sort((a, b) => b.usageCount - a.usageCount);

    // Write output files
    console.log('\nWriting export files...');
    const tagMetadata = activeTags.length > 0
      ? { filteredByTags: activeTags, totalBeforeFilter: allTestsRaw.length }
      : {};

    await writeJsonFile('api-tests.json', {
      exportedAt: new Date().toISOString(),
      site: DD_SITE,
      ...tagMetadata,
      count: transformedApiTests.length,
      tests: transformedApiTests,
    });

    await writeJsonFile('browser-tests.json', {
      exportedAt: new Date().toISOString(),
      site: DD_SITE,
      ...tagMetadata,
      count: transformedBrowserTests.length,
      tests: transformedBrowserTests,
      ...(transformedBrowserSubtests.length > 0 ? {
        subtestCount: transformedBrowserSubtests.length,
        subtests: transformedBrowserSubtests,
      } : {}),
    });

    await writeJsonFile('global-variables.json', {
      exportedAt: new Date().toISOString(),
      site: DD_SITE,
      ...tagMetadata,
      count: globalVariables.length,
      variables: globalVariables,
    });

    await writeJsonFile('private-locations.json', {
      exportedAt: new Date().toISOString(),
      site: DD_SITE,
      ...tagMetadata,
      count: mergedPrivateLocations.length,
      locations: mergedPrivateLocations,
      note: 'Private locations with Checkly slugs. Create these private locations in Checkly using the checklySlug as the slug.',
    });

    await writeJsonFile('public-locations.json', {
      exportedAt: new Date().toISOString(),
      site: DD_SITE,
      ...tagMetadata,
      count: extractedLocations.publicLocations.length,
      locations: extractedLocations.publicLocations,
      unmapped: extractedLocations.unmappedLocations,
      locationMap: PUBLIC_LOCATION_MAP,
      note: 'Datadog to Checkly location mapping. Unmapped locations may need manual review.',
    });

    // Summary file with all data
    await writeJsonFile('export-summary.json', {
      exportedAt: new Date().toISOString(),
      site: DD_SITE,
      ...tagMetadata,
      summary: {
        apiTests: apiTestsDetailed.length,
        browserTests: browserTestsDetailed.length,
        browserSubtests: browserSubtests.length,
        globalVariables: globalVariables.length,
        privateLocations: mergedPrivateLocations.length,
        publicLocations: extractedLocations.publicLocations.length,
        unmappedLocations: extractedLocations.unmappedLocations.length,
      },
    });

    console.log('\n' + '='.repeat(60));
    console.log('Export completed successfully!');
    console.log('='.repeat(60));
    console.log('\nExported files:');
    console.log('  - exports/api-tests.json');
    console.log('  - exports/browser-tests.json');
    console.log('  - exports/global-variables.json');
    console.log('  - exports/private-locations.json');
    console.log('  - exports/public-locations.json');
    console.log('  - exports/export-summary.json');

    if (extractedLocations.unmappedLocations.length > 0) {
      console.log('\nUnmapped locations (need manual mapping):');
      extractedLocations.unmappedLocations.forEach(loc => console.log(`  - ${loc}`));
    }

    if (mergedPrivateLocations.length > 0) {
      console.log('\nPrivate locations (create in Checkly with these slugs):');
      mergedPrivateLocations.forEach(loc => {
        const nameInfo = loc.name ? ` (${loc.name})` : '';
        console.log(`  - ${loc.checklySlug}${nameInfo} [${loc.usageCount} checks]`);
      });
    }

  } catch (error) {
    console.error('\nExport failed:', (error as Error).message);
    process.exit(1);
  }
}

// ESM main-guard: only run if this file is the direct entry point.
// Required so tool-tests can import transformTestLocations without triggering the
// live Datadog export (matches the guard already used by src/02-08, 11, 12).
const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main();
}

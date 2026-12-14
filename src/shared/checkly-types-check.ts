/**
 * Runtime check that asks Checkly which construct types are shipping today,
 * and warns the operator if Checkly has added one this migrator does not
 * know how to produce. Called from step 01 (export) before the pipeline
 * does any real work.
 *
 * Sources checked, in order:
 *   1. `https://www.checklyhq.com/docs/llms.txt` — Checkly's official
 *      machine-readable documentation index. The "DETECT" section lists
 *      every current Monitor / Check construct by name.
 *
 * Failure to reach the network is NEVER fatal — the migration proceeds
 * with a one-line note. This is a passive warning surface, not a gate.
 */

const LLMS_TXT_URL = 'https://www.checklyhq.com/docs/llms.txt';
const FETCH_TIMEOUT_MS = 8_000;

/**
 * Every Checkly construct the Datadog migrator has an explicit mapping
 * for, either as a supported target or as a documented "no source
 * equivalent" (HeartbeatMonitor, TracerouteMonitor, AgenticCheck,
 * PlaywrightCheck). Anything NOT in this set that Checkly starts shipping
 * will trigger a warning so the migrator gets an audit trail when the
 * mapping table goes stale.
 */
const KNOWN_CHECKLY_TYPES: ReadonlySet<string> = new Set([
  // Monitors
  'UrlMonitor',
  'DnsMonitor',
  'TcpMonitor',
  'IcmpMonitor',
  'TracerouteMonitor',
  'GrpcMonitor',
  'SslMonitor',
  'HeartbeatMonitor',
  // Checks
  'ApiCheck',
  'MultiStepCheck',
  'BrowserCheck',
  'PlaywrightCheck',
  'AgenticCheck',
]);

/** What this migrator currently produces. Everything else is a gap. */
const DATADOG_MIGRATOR_PRODUCES: ReadonlySet<string> = new Set([
  'ApiCheck',       // subtype: http
  'MultiStepCheck', // subtype: multi
  'BrowserCheck',   // Browser tests
  'TcpMonitor',     // subtype: tcp
  'DnsMonitor',     // subtype: dns
  'SslMonitor',     // subtype: ssl
  'IcmpMonitor',    // subtype: icmp
  'GrpcMonitor',    // subtype: grpc
]);

export interface CheckTypeAuditResult {
  reachable: boolean;
  discovered: string[];
  newSinceLastAudit: string[];
  notYetProduced: string[];
  note?: string;
}

/**
 * Hit the Checkly docs index and return the audit result. Safe to call
 * from any numbered step — the exporter (step 01) calls it unconditionally.
 */
export async function auditChecklyTypes(): Promise<CheckTypeAuditResult> {
  const text = await safeFetch(LLMS_TXT_URL);
  if (text === null) {
    return {
      reachable: false,
      discovered: [],
      newSinceLastAudit: [],
      notYetProduced: [],
      note: `Could not reach ${LLMS_TXT_URL} within ${FETCH_TIMEOUT_MS}ms; skipping Checkly-type audit.`,
    };
  }

  const discovered = extractConstructNames(text);
  const newSinceLastAudit = discovered.filter(name => !KNOWN_CHECKLY_TYPES.has(name));
  const notYetProduced = discovered.filter(
    name => KNOWN_CHECKLY_TYPES.has(name) && !DATADOG_MIGRATOR_PRODUCES.has(name),
  );

  return { reachable: true, discovered, newSinceLastAudit, notYetProduced };
}

/**
 * Pretty-print the audit result as a block of console lines. Called from
 * step 01 so the operator sees it in the migration log.
 */
export function logAuditResult(result: CheckTypeAuditResult): void {
  console.log('='.repeat(60));
  console.log('Checkly Construct Audit');
  console.log('='.repeat(60));
  if (!result.reachable) {
    console.log(result.note);
    return;
  }

  console.log(`  Discovered ${result.discovered.length} Checkly construct(s) in the live docs index.`);

  if (result.newSinceLastAudit.length > 0) {
    console.log('');
    console.log('  ⚠ Checkly ships construct(s) this migrator does not know about:');
    for (const name of result.newSinceLastAudit) console.log(`    - ${name}`);
    console.log('');
    console.log('  Update src/shared/checkly-types-check.ts (KNOWN_CHECKLY_TYPES) and decide');
    console.log('  whether any Datadog subtype should map to the new construct(s).');
  }

  if (result.notYetProduced.length > 0) {
    console.log('');
    console.log('  Checkly constructs that this migrator does not yet produce (expected if no source equivalent):');
    for (const name of result.notYetProduced) console.log(`    - ${name}`);
  }
}

/**
 * Parse the Checkly llms.txt. The format is a flat markdown-style list
 * where each entry is `- [TypeName Construct](url): ...`. The pattern
 * is lenient on purpose — Checkly occasionally tweaks the index format.
 */
export function extractConstructNames(text: string): string[] {
  const names = new Set<string>();
  // Match `[Foo Construct]` or `[FooConstruct]` or plain `Foo Construct`.
  const bracketPattern = /\[([A-Z][A-Za-z]+(?:Monitor|Check))\s+Construct\]/g;
  let match: RegExpExecArray | null;
  while ((match = bracketPattern.exec(text)) !== null) {
    names.add(match[1]);
  }
  // Fallback: catch bare `FooMonitor` / `FooCheck` constructor names in the
  // text (e.g. an updated docs page that moves to a different list format).
  const barePattern = /\b([A-Z][a-zA-Z]+(?:Monitor|Check))\b/g;
  while ((match = barePattern.exec(text)) !== null) {
    // Exclude the generic words "Monitor" and "Check" alone.
    const name = match[1];
    if (name === 'Monitor' || name === 'Check') continue;
    names.add(name);
  }
  return Array.from(names).sort();
}

async function safeFetch(url: string): Promise<string | null> {
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'text/plain, text/markdown, */*' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    return await resp.text();
  } catch {
    return null;
  }
}

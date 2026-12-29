import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
export type EvidenceBasis = 'observed' | 'inferred' | 'unresolved';
export interface WorkflowEvidence {
    id: string;
    file: string;
    line: number;
    endLine: number;
    quote: string;
    cell?: number;
}
export interface WorkflowDocument {
    workflowVersion: '1.0';
    title: string;
    producer: {
        kind: 'host-llm';
        host: 'copilot' | 'codex' | 'claude-code' | 'unknown';
        model?: string;
    };
    revision: {
        id: string;
        parent?: string;
    };
    request: {
        question: string;
        scope: string;
        entrypoints?: string[];
        configuration?: string;
    };
    phases: {
        id: string;
        label: string;
    }[];
    nodes: {
        id: string;
        label: string;
        phase: string;
        parent?: string;
        kind?: string;
        detail?: string;
        basis: EvidenceBasis;
        evidence: string[];
    }[];
    edges: {
        id: string;
        source: string;
        target: string;
        label: string;
        kind?: string;
        basis: EvidenceBasis;
        evidence: string[];
    }[];
    findings: {
        id: string;
        title: string;
        message: string;
        severity: 'low' | 'medium' | 'high';
        nodeIds: string[];
        edgeIds?: string[];
        basis: EvidenceBasis;
        evidence: string[];
        counterEvidence?: string[];
        suggestion?: string;
    }[];
    evidence: WorkflowEvidence[];
    coverage: {
        status: 'scoped' | 'partial';
        summary: string;
        inspectedFiles: string[];
        limitations: string[];
    };
    verification?: {
        files: Record<string, string>;
        publishedAt: string;
    };
}
export interface ValidationIssue {
    path: string;
    message: string;
}
/** Why a tracked file no longer matches its reference fingerprint. */
export type StaleReason = 'changed' | 'missing' | 'unreadable' | 'too-large';
export interface StaleFile {
    rel: string;
    real?: string;
    reason: StaleReason;
}
export interface ValidatedWorkflow {
    document: WorkflowDocument;
    /** Realpaths read during validation. */
    files: string[];
    /** Realpaths (or the lexical path when missing) of stale tracked files. */
    staleFiles: string[];
    /** The same set as staleFiles, with the workspace-relative path and the reason, sorted by rel. */
    stale: StaleFile[];
    /** Current SHA-256 of the raw bytes of every tracked file (<= MAX_SOURCE_BYTES) that was read. */
    fingerprints: Record<string, string>;
}
export interface ValidateOptions {
    /** rel -> sha256 observed when the panel adopted this unverified revision. */
    baseline?: Readonly<Record<string, string>>;
    /** Reads raw bytes; the default stats the path (regular file, <= limit) and reads it from disk. */
    readBytes?: (absolutePath: string, limit: number) => Promise<Uint8Array>;
    /**
     * Absolute paths of MLView files (the panel's artifact): another name for one of them (a hard
     * link or case alias) is never cited, read or fingerprinted, like the helper's draft/output.
     */
    ownedFiles?: readonly string[];
}
export const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
/** Deepest JSON nesting accepted in a cited notebook, matching the helper. */
const MAX_NOTEBOOK_DEPTH = 500;
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** verification.files holds at most 2000 keys, so at most 2000 tracked files can be fingerprinted (mirrors the helper). */
export const MAX_TRACKED_FILES = 2000;
const TRACKED_LIMIT_MESSAGE = `at most ${MAX_TRACKED_FILES} distinct tracked files (cited evidence files plus inspected project files) can be fingerprinted; list fewer files`;
const OWNED_EVIDENCE_MESSAGE = 'evidence must cite project files, not an MLView artifact, draft or installed MLView skill file';
const OWNED_PREFIXES = ['.mlview/', '.agents/skills/mlview/', '.claude/skills/mlview/', '.github/skills/mlview/'];
const OWNED_SUFFIXES = ['.mlview.json', '.draft.json'];
/**
 * A-Z folded to a-z, plus the only two non-ASCII code points whose case fold is an ASCII letter:
 * U+017F LATIN SMALL LETTER LONG S (s) and U+212A KELVIN SIGN (k). A case-insensitive volume such
 * as APFS resolves ".claude/\u017fkills/mlview/SKILL.md" to the installed skill file, so the owned
 * rule must see that spelling as ".claude/skills/...". Identical to the helper.
 */
const ownedFold = (rel: string): string => rel.replace(/[A-Z\u017f\u212a]/g, c => c === '\u017f' ? 's' : c === '\u212a' ? 'k' : String.fromCharCode(c.charCodeAt(0) + 32));
/**
 * MLView's own files: artifacts, drafts and the installed skill, case-insensitive over A-Z plus
 * the long s and Kelvin sign spellings (mirrors the helper).
 */
export function isOwnedPath(rel: string): boolean {
    const f = ownedFold(rel);
    return OWNED_PREFIXES.some(p => f.startsWith(p)) || OWNED_SUFFIXES.some(s => f.endsWith(s));
}
/** tracked(doc): the cited evidence files plus every inspected file that is not MLView-owned, first-seen order. */
export function trackedFiles(doc: Pick<WorkflowDocument, 'evidence' | 'coverage'>): string[] {
    const out = new Set<string>();
    for (const e of doc.evidence)
        out.add(e.file);
    for (const rel of doc.coverage.inspectedFiles)
        if (!isOwnedPath(rel))
            out.add(rel);
    return [...out];
}
const stripBom = (value: string): string => value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
/** CRLF, then CR, normalised to LF, then split on LF. */
export function splitLines(text: string): string[] {
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}
/**
 * The one quote comparison, identical to the helper's: the quote must equal the cited lines joined
 * with LF exactly (a CR inside the quote never matches), except that on line 1 a single leading
 * U+FEFF is ignored on both sides.
 */
export function quoteMatches(quote: string, lines: readonly string[], line: number, endLine: number): boolean {
    if (line < 1 || endLine < line || endLine > lines.length)
        return false;
    const citedCount = endLine - line + 1;
    const q = line === 1 ? stripBom(quote) : quote;
    const quoteLines = q.split('\n');
    if (quoteLines.length !== citedCount)
        return false;
    for (let i = 0; i < citedCount; i++) {
        const cited = line === 1 && i === 0 ? stripBom(lines[0]!) : lines[line - 1 + i]!;
        if (quoteLines[i] !== cited)
            return false;
    }
    return true;
}
/**
 * True when `value` has more than `maximum` Unicode code points, the unit the helper (Python len)
 * and JSON Schema maxLength count. The UTF-16 length is an upper bound, so short strings skip the count.
 */
const longerThan = (value: string, maximum: number): boolean => value.length > maximum && [...value].length > maximum;
const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** Strict UTF-8 decode with at most one leading U+FEFF removed; undefined when the bytes are not UTF-8. */
export function decodeSourceText(bytes: Uint8Array): string | undefined {
    try {
        return stripBom(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    }
    catch {
        return undefined;
    }
}
type ReadFailure = 'missing' | 'not-regular' | 'too-large' | 'unreadable';
export class SourceReadError extends Error {
    constructor(readonly reason: ReadFailure) {
        super(reason);
    }
}
function readFailure(error: unknown): ReadFailure {
    if (error instanceof SourceReadError)
        return error.reason;
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? 'missing' : 'unreadable';
}
/** Default reader: a regular file no larger than `limit`, read as raw bytes from one open handle. */
export async function readSourceBytes(absolutePath: string, limit: number): Promise<Uint8Array> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
        const flags = process.platform === 'win32' ? 'r' : (fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
        handle = await fs.open(absolutePath, flags);
    }
    catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'EISDIR' || code === 'ENXIO' || code === 'EOPNOTSUPP')
            throw new SourceReadError('not-regular');
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            try {
                if (!(await fs.stat(absolutePath)).isFile())
                    throw new SourceReadError('not-regular');
            }
            catch (statError) {
                if (statError instanceof SourceReadError)
                    throw statError;
            }
        }
        throw new SourceReadError(readFailure(error));
    }
    try {
        const stat = await handle.stat();
        if (!stat.isFile())
            throw new SourceReadError('not-regular');
        if (stat.size > limit)
            throw new SourceReadError('too-large');
        const capacity = Math.max(1, limit + 1);
        let target = new Uint8Array(Math.min(Math.max(stat.size + 1, 1), capacity));
        let total = 0;
        while (total < capacity) {
            if (total === target.length) {
                const grown = new Uint8Array(Math.min(Math.max(target.length * 2, 4096), capacity));
                grown.set(target.subarray(0, total));
                target = grown;
            }
            const { bytesRead } = await handle.read(target, total, target.length - total, null);
            if (bytesRead === 0)
                break;
            total += bytesRead;
        }
        if (total > limit)
            throw new SourceReadError('too-large');
        return target.subarray(0, total);
    }
    catch (error) {
        if (error instanceof SourceReadError)
            throw error;
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'EISDIR')
            throw new SourceReadError('not-regular');
        throw new SourceReadError(readFailure(error));
    }
    finally {
        await handle.close().catch(() => undefined);
    }
}
const BASIS = new Set(['observed', 'inferred', 'unresolved']);
const HOSTS = new Set(['copilot', 'codex', 'claude-code', 'unknown']);
const SEVERITIES = new Set(['low', 'medium', 'high']);
const ID = ID_PATTERN;
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;
const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
/**
 * Set membership without coercion. String() on a JSON object whose "toString" member is not a
 * function throws, so untrusted values are never converted.
 */
const isMember = (set: ReadonlySet<string>, value: unknown): boolean => typeof value === 'string' && set.has(value);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string' && x.length > 0);
const relativePath = (value: string): boolean => value.length > 0 && !longerThan(value, 500) && !path.posix.isAbsolute(value) && !value.includes('\\') && !value.split('/').some(part => part === '' || part === '.' || part === '..') && !value.includes('\0') && !/^[A-Za-z]:/.test(value);
const strictRfc3339 = (value: string): boolean => {
    const match = RFC3339.exec(value);
    if (!match)
        return false;
    const [, year, month, day, hour, minute, second, offsetHour = '00', offsetMinute = '00'] = match;
    const parts = [year, month, day, hour, minute, second, offsetHour, offsetMinute].map(Number);
    if (parts.slice(3, 6).some((part, i) => part > [23, 59, 59][i]!) || parts[6]! > 23 || parts[7]! > 59)
        return false;
    if (parts[0] === 0)
        return false;
    const date = new Date(0);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCFullYear(parts[0]!, parts[1]! - 1, parts[2]!);
    return date.getUTCFullYear() === parts[0] && date.getUTCMonth() === parts[1]! - 1 && date.getUTCDate() === parts[2];
};
function maxText(o: Record<string, unknown>, key: string, maximum: number, at: string, out: ValidationIssue[]): void {
    if (typeof o[key] === 'string' && longerThan(o[key] as string, maximum))
        out.push({ path: `${at}.${key}`, message: `must be at most ${maximum} characters` });
}
const text = (o: Record<string, unknown>, k: string, at: string, out: ValidationIssue[]): string => {
    if (typeof o[k] !== 'string' || (o[k] as string).length === 0)
        out.push({ path: `${at}.${k}`, message: 'must be a non-empty string' });
    return typeof o[k] === 'string' ? o[k] as string : '';
};
function exactKeys(o: Record<string, unknown>, allowed: string[], required: string[], at: string, out: ValidationIssue[]): void {
    for (const k of required)
        if (!own(o, k))
            out.push({ path: `${at}.${k}`, message: 'is required' });
    for (const k of Object.keys(o))
        if (!allowed.includes(k))
            out.push({ path: `${at}.${k}`, message: 'is not allowed' });
}
function unique(items: {
    id: string;
}[], at: string, out: ValidationIssue[]): Set<string> {
    const ids = new Set<string>();
    for (let i = 0; i < items.length; i++) {
        const id: unknown = items[i]?.id;
        // A non-string id already has its own issue; never coerce it.
        if (typeof id !== 'string' || !id)
            continue;
        if (!ID.test(id))
            out.push({ path: `${at}[${i}].id`, message: 'has an invalid ID format' });
        if (ids.has(id))
            out.push({ path: `${at}[${i}].id`, message: 'must be unique' });
        ids.add(id);
    }
    return ids;
}
function parseList(v: unknown, at: string, out: ValidationIssue[]): Record<string, unknown>[] {
    if (!Array.isArray(v)) {
        out.push({ path: at, message: 'must be an array' });
        return [];
    }
    return v.map((x, i) => {
        if (!object(x)) {
            out.push({ path: `${at}[${i}]`, message: 'must be an object' });
            return {};
        }
        return x;
    });
}
export function validateWorkflowStructure(raw: unknown): {
    document?: WorkflowDocument;
    issues: ValidationIssue[];
} {
    const issues: ValidationIssue[] = [];
    if (!object(raw))
        return { issues: [{ path: '$', message: 'must be an object' }] };
    exactKeys(raw, ['workflowVersion', 'title', 'producer', 'revision', 'request', 'phases', 'nodes', 'edges', 'findings', 'evidence', 'coverage', 'verification'], ['workflowVersion', 'title', 'producer', 'revision', 'request', 'phases', 'nodes', 'edges', 'findings', 'evidence', 'coverage'], '$', issues);
    if (raw.workflowVersion !== '1.0')
        issues.push({ path: '$.workflowVersion', message: 'must equal "1.0"' });
    text(raw, 'title', '$', issues);
    if (typeof raw.title === 'string' && longerThan(raw.title, 200))
        issues.push({ path: '$.title', message: 'must be at most 200 characters' });
    const producer = object(raw.producer) ? raw.producer : {};
    exactKeys(producer, ['kind', 'host', 'model'], ['kind', 'host'], '$.producer', issues);
    if (producer.kind !== 'host-llm')
        issues.push({ path: '$.producer.kind', message: 'must equal "host-llm"' });
    if (typeof producer.host !== 'string' || !HOSTS.has(producer.host))
        issues.push({ path: '$.producer.host', message: 'is unsupported' });
    if (own(producer, 'model') && typeof producer.model !== 'string')
        issues.push({ path: '$.producer.model', message: 'must be a string' });
    if (own(producer, 'model')) {
        maxText(producer, 'model', 200, '$.producer', issues);
        if (producer.model === '')
            issues.push({ path: '$.producer.model', message: 'must not be empty' });
    }
    const revision = object(raw.revision) ? raw.revision : {};
    exactKeys(revision, ['id', 'parent'], ['id'], '$.revision', issues);
    text(revision, 'id', '$.revision', issues);
    if (typeof revision.id === 'string' && !ID.test(revision.id))
        issues.push({ path: '$.revision.id', message: 'has an invalid ID format' });
    if (own(revision, 'parent') && typeof revision.parent !== 'string')
        issues.push({ path: '$.revision.parent', message: 'must be a string' });
    if (revision.parent === revision.id)
        issues.push({ path: '$.revision.parent', message: 'cannot equal revision id' });
    if (typeof revision.parent === 'string' && !ID.test(revision.parent))
        issues.push({ path: '$.revision.parent', message: 'has an invalid ID format' });
    const request = object(raw.request) ? raw.request : {};
    exactKeys(request, ['question', 'scope', 'entrypoints', 'configuration'], ['question', 'scope'], '$.request', issues);
    text(request, 'question', '$.request', issues);
    text(request, 'scope', '$.request', issues);
    maxText(request, 'question', 4000, '$.request', issues);
    maxText(request, 'scope', 2000, '$.request', issues);
    if (own(request, 'entrypoints') && !strings(request.entrypoints))
        issues.push({ path: '$.request.entrypoints', message: 'must be non-empty strings' });
    if (Array.isArray(request.entrypoints)) {
        if (request.entrypoints.length > 100)
            issues.push({ path: '$.request.entrypoints', message: 'must contain at most 100 paths' });
        request.entrypoints.forEach((value, i) => { if (typeof value === 'string' && !relativePath(value))
            issues.push({ path: `$.request.entrypoints[${i}]`, message: 'must be a slash-separated workspace-relative path' }); });
    }
    if (own(request, 'configuration') && typeof request.configuration !== 'string')
        issues.push({ path: '$.request.configuration', message: 'must be a string' });
    if (own(request, 'configuration')) {
        maxText(request, 'configuration', 2000, '$.request', issues);
        if (request.configuration === '')
            issues.push({ path: '$.request.configuration', message: 'must not be empty' });
    }
    const limits: [
        string,
        Record<string, unknown>[],
        number,
        number
    ][] = [['$.phases', parseList(raw.phases, '$.phases', issues), 1, 100], ['$.nodes', parseList(raw.nodes, '$.nodes', issues), 1, 2000], ['$.edges', parseList(raw.edges, '$.edges', issues), 0, 4000], ['$.findings', parseList(raw.findings, '$.findings', issues), 0, 1000], ['$.evidence', parseList(raw.evidence, '$.evidence', issues), 0, 5000]];
    for (const [at, list, min, max] of limits)
        if (list.length < min || list.length > max)
            issues.push({ path: at, message: `must contain ${min}..${max} items` });
    const phases = limits[0]![1];
    phases.forEach((x, i) => { const at = `$.phases[${i}]`; exactKeys(x, ['id', 'label'], ['id', 'label'], at, issues); text(x, 'id', at, issues); text(x, 'label', at, issues); maxText(x, 'label', 200, at, issues); });
    const nodes = limits[1]![1];
    nodes.forEach((x, i) => {
        const a = `$.nodes[${i}]`;
        exactKeys(x, ['id', 'label', 'phase', 'parent', 'kind', 'detail', 'basis', 'evidence'], ['id', 'label', 'phase', 'basis', 'evidence'], a, issues);
        ['id', 'label', 'phase'].forEach(k => text(x, k, a, issues));
        maxText(x, 'label', 300, a, issues);
        maxText(x, 'kind', 100, a, issues);
        maxText(x, 'detail', 8000, a, issues);
        if (!isMember(BASIS, x.basis))
            issues.push({ path: `${a}.basis`, message: 'is invalid' });
        if (!strings(x.evidence) && !(Array.isArray(x.evidence) && x.evidence.length === 0))
            issues.push({ path: `${a}.evidence`, message: 'must be string IDs' });
        for (const k of ['parent', 'kind', 'detail'])
            if (own(x, k) && typeof x[k] !== 'string')
                issues.push({ path: `${a}.${k}`, message: 'must be a string' });
        if (x.kind === '')
            issues.push({ path: `${a}.kind`, message: 'must not be empty' });
    });
    const edges = limits[2]![1];
    edges.forEach((x, i) => {
        const a = `$.edges[${i}]`;
        exactKeys(x, ['id', 'source', 'target', 'label', 'kind', 'basis', 'evidence'], ['id', 'source', 'target', 'label', 'basis', 'evidence'], a, issues);
        ['id', 'source', 'target', 'label'].forEach(k => text(x, k, a, issues));
        maxText(x, 'label', 300, a, issues);
        maxText(x, 'kind', 100, a, issues);
        if (!isMember(BASIS, x.basis))
            issues.push({ path: `${a}.basis`, message: 'is invalid' });
        if (!Array.isArray(x.evidence) || !x.evidence.every(y => typeof y === 'string'))
            issues.push({ path: `${a}.evidence`, message: 'must be string IDs' });
        if (own(x, 'kind') && typeof x.kind !== 'string')
            issues.push({ path: `${a}.kind`, message: 'must be a string' });
        if (x.kind === '')
            issues.push({ path: `${a}.kind`, message: 'must not be empty' });
    });
    const findings = limits[3]![1];
    findings.forEach((x, i) => {
        const a = `$.findings[${i}]`;
        exactKeys(x, ['id', 'title', 'message', 'severity', 'nodeIds', 'edgeIds', 'basis', 'evidence', 'counterEvidence', 'suggestion'], ['id', 'title', 'message', 'severity', 'nodeIds', 'basis', 'evidence'], a, issues);
        ['id', 'title', 'message'].forEach(k => text(x, k, a, issues));
        maxText(x, 'title', 300, a, issues);
        maxText(x, 'message', 8000, a, issues);
        maxText(x, 'suggestion', 4000, a, issues);
        if (!isMember(SEVERITIES, x.severity))
            issues.push({ path: `${a}.severity`, message: 'is invalid' });
        if (!isMember(BASIS, x.basis))
            issues.push({ path: `${a}.basis`, message: 'is invalid' });
        for (const k of ['nodeIds', 'evidence', 'edgeIds', 'counterEvidence'])
            if (own(x, k) && !strings(x[k]) && !(Array.isArray(x[k]) && x[k].length === 0))
                issues.push({ path: `${a}.${k}`, message: 'must contain string IDs' });
        if (own(x, 'suggestion') && typeof x.suggestion !== 'string')
            issues.push({ path: `${a}.suggestion`, message: 'must be a string' });
    });
    const evidence = limits[4]![1];
    evidence.forEach((x, i) => {
        const a = `$.evidence[${i}]`;
        exactKeys(x, ['id', 'file', 'line', 'endLine', 'quote', 'cell'], ['id', 'file', 'line', 'endLine', 'quote'], a, issues);
        ['id', 'file'].forEach(k => text(x, k, a, issues));
        if (typeof x.file === 'string' && !relativePath(x.file))
            issues.push({ path: `${a}.file`, message: 'must be a slash-separated workspace-relative path' });
        if (typeof x.file === 'string' && isOwnedPath(x.file))
            issues.push({ path: `${a}.file`, message: OWNED_EVIDENCE_MESSAGE });
        if (typeof x.quote !== 'string')
            issues.push({ path: `${a}.quote`, message: 'must be a string' });
        if (typeof x.quote === 'string' && longerThan(x.quote, 16000))
            issues.push({ path: `${a}.quote`, message: 'must be at most 16000 characters' });
        for (const k of ['line', 'endLine'])
            if (!Number.isInteger(x[k]) || (x[k] as number) < 1)
                issues.push({ path: `${a}.${k}`, message: 'must be a positive integer' });
        if (Number.isInteger(x.line) && Number.isInteger(x.endLine) && (x.endLine as number) < (x.line as number))
            issues.push({ path: `${a}.endLine`, message: 'must be at least line' });
        if (own(x, 'cell') && (!Number.isInteger(x.cell) || (x.cell as number) < 0))
            issues.push({ path: `${a}.cell`, message: 'must be a zero-based integer' });
    });
    const coverage = object(raw.coverage) ? raw.coverage : {};
    exactKeys(coverage, ['status', 'summary', 'inspectedFiles', 'limitations'], ['status', 'summary', 'inspectedFiles', 'limitations'], '$.coverage', issues);
    if (coverage.status !== 'scoped' && coverage.status !== 'partial')
        issues.push({ path: '$.coverage.status', message: 'must be scoped or partial' });
    text(coverage, 'summary', '$.coverage', issues);
    maxText(coverage, 'summary', 4000, '$.coverage', issues);
    for (const k of ['inspectedFiles', 'limitations'])
        if (!Array.isArray(coverage[k]) || !(coverage[k] as unknown[]).every(x => typeof x === 'string'))
            issues.push({ path: `$.coverage.${k}`, message: 'must be strings' });
    if (Array.isArray(coverage.inspectedFiles)) {
        if (coverage.inspectedFiles.length > 2000)
            issues.push({ path: '$.coverage.inspectedFiles', message: 'must contain at most 2000 paths' });
        coverage.inspectedFiles.forEach((v, i) => { if (typeof v !== 'string' || !relativePath(v))
            issues.push({ path: `$.coverage.inspectedFiles[${i}]`, message: 'must contain non-empty workspace-relative paths' }); });
        // tracked(doc) as written, like the helper: cited files plus inspected files that are not MLView-owned.
        const tracked = new Set<string>();
        for (const x of evidence)
            if (typeof x.file === 'string')
                tracked.add(x.file);
        for (const v of coverage.inspectedFiles)
            if (typeof v === 'string' && !isOwnedPath(v))
                tracked.add(v);
        if (tracked.size > MAX_TRACKED_FILES)
            issues.push({ path: '$.coverage.inspectedFiles', message: TRACKED_LIMIT_MESSAGE });
    }
    if (Array.isArray(coverage.limitations)) {
        if (coverage.limitations.length > 500)
            issues.push({ path: '$.coverage.limitations', message: 'must contain at most 500 items' });
        coverage.limitations.forEach((v, i) => { if (typeof v !== 'string' || !v || longerThan(v, 2000))
            issues.push({ path: `$.coverage.limitations[${i}]`, message: 'must contain non-empty strings of at most 2000 characters' }); });
    }
    if (own(raw, 'verification') && !object(raw.verification))
        issues.push({ path: '$.verification', message: 'must be an object' });
    if (object(raw.verification)) {
        exactKeys(raw.verification, ['files', 'publishedAt'], ['files', 'publishedAt'], '$.verification', issues);
        if (!object(raw.verification.files) || Object.values(raw.verification.files).some(x => typeof x !== 'string' || !/^[a-f0-9]{64}$/.test(x)))
            issues.push({ path: '$.verification.files', message: 'must map paths to lowercase SHA-256 hashes' });
        if (object(raw.verification.files)) {
            if (Object.keys(raw.verification.files).length > 2000)
                issues.push({ path: '$.verification.files', message: 'must contain at most 2000 files' });
            for (const key of Object.keys(raw.verification.files))
                if (!relativePath(key))
                    issues.push({ path: `$.verification.files.${key}`, message: 'must use a workspace-relative path' });
        }
        const published = text(raw.verification, 'publishedAt', '$.verification', issues);
        if (published && !strictRfc3339(published))
            issues.push({ path: '$.verification.publishedAt', message: 'must be an ISO date-time' });
    }
    const phaseIds = unique(phases as {
        id: string;
    }[], '$.phases', issues), nodeIds = unique(nodes as {
        id: string;
    }[], '$.nodes', issues), edgeIds = unique(edges as {
        id: string;
    }[], '$.edges', issues), evidenceIds = unique(evidence as {
        id: string;
    }[], '$.evidence', issues);
    unique(findings as {
        id: string;
    }[], '$.findings', issues);
    nodes.forEach((n, i) => {
        if (!isMember(phaseIds, n.phase))
            issues.push({ path: `$.nodes[${i}].phase`, message: 'references an unknown phase' });
        // Present means checked: an empty string is no more a root marker than null is.
        if (typeof n.parent === 'string' && !nodeIds.has(n.parent))
            issues.push({ path: `$.nodes[${i}].parent`, message: n.parent === '' ? 'must be the ID of a different node; omit parent for root nodes' : 'references an unknown node' });
    });
    edges.forEach((e, i) => {
        for (const k of ['source', 'target'])
            if (!isMember(nodeIds, e[k]))
                issues.push({ path: `$.edges[${i}].${k}`, message: 'references an unknown node' });
    });
    const checkRefs = (xs: unknown, valid: Set<string>, at: string) => {
        if (!Array.isArray(xs))
            return;
        if (xs.length > 100)
            issues.push({ path: at, message: 'must contain at most 100 IDs' });
        const seen = new Set<string>();
        xs.forEach((x, i) => {
            if (typeof x === 'string' && seen.has(x))
                issues.push({ path: `${at}[${i}]`, message: 'must be unique' });
            if (typeof x === 'string')
                seen.add(x);
            if (typeof x !== 'string' || !ID.test(x) || !valid.has(x))
                issues.push({ path: `${at}[${i}]`, message: 'references an unknown or invalid id' });
        });
    };
    nodes.forEach((n, i) => checkRefs(n.evidence, evidenceIds, `$.nodes[${i}].evidence`));
    edges.forEach((e, i) => checkRefs(e.evidence, evidenceIds, `$.edges[${i}].evidence`));
    findings.forEach((f, i) => { checkRefs(f.nodeIds, nodeIds, `$.findings[${i}].nodeIds`); checkRefs(f.edgeIds, edgeIds, `$.findings[${i}].edgeIds`); checkRefs(f.evidence, evidenceIds, `$.findings[${i}].evidence`); checkRefs(f.counterEvidence, evidenceIds, `$.findings[${i}].counterEvidence`); });
    const conceptualParents = new Set<string>();
    for (const node of nodes) {
        if (typeof node.id === 'string' && ID.test(node.id) && typeof node.parent === 'string' && nodeIds.has(node.parent) && node.parent !== node.id)
            conceptualParents.add(node.parent);
    }
    nodes.forEach((node, i) => {
        if (Array.isArray(node.evidence) && node.evidence.length === 0 && node.basis !== 'unresolved' && !isMember(conceptualParents, node.id))
            issues.push({ path: `$.nodes[${i}].evidence`, message: 'empty evidence requires unresolved basis or a conceptual parent with children' });
    });
    edges.forEach((edge, i) => {
        if (Array.isArray(edge.evidence) && edge.evidence.length === 0 && edge.basis !== 'unresolved')
            issues.push({ path: `$.edges[${i}].evidence`, message: 'empty evidence requires unresolved basis' });
    });
    findings.forEach((finding, i) => {
        if (Array.isArray(finding.evidence) && finding.evidence.length === 0 && finding.basis !== 'unresolved')
            issues.push({ path: `$.findings[${i}].evidence`, message: 'empty evidence requires unresolved basis' });
    });
    // Resolve each parent chain once, through a map. Looking each parent up with Array.find would
    // make a valid maximum-size nested workflow quadratic-to-cubic work for untrusted input.
    // Keyed by string ids only: a parent reference is always a string, and a non-string id already
    // has its own issue.
    const nodeById = new Map<string, Record<string, unknown>>();
    for (const n of nodes)
        if (typeof n.id === 'string')
            nodeById.set(n.id, n);
    const resolvedParents = new Set<string>();
    let cyclicParents = false;
    for (const node of nodes) {
        let current: Record<string, unknown> | undefined = node;
        const chain: string[] = [];
        const inChain = new Set<string>();
        while (current && typeof current.id === 'string') {
            const id = current.id;
            if (resolvedParents.has(id))
                break;
            if (inChain.has(id)) {
                cyclicParents = true;
                break;
            }
            inChain.add(id);
            chain.push(id);
            current = typeof current.parent === 'string' ? nodeById.get(current.parent) : undefined;
        }
        for (const id of chain)
            resolvedParents.add(id);
        if (cyclicParents)
            break;
    }
    if (cyclicParents)
        issues.push({ path: '$.nodes', message: 'parent relationships must form a forest' });
    unpairedSurrogates(raw, issues);
    return issues.length ? { issues } : { document: raw as unknown as WorkflowDocument, issues };
}
/**
 * Every string and object key must be valid Unicode: JSON.parse accepts escapes such as "\ud83d"
 * that no UTF-8 writer can encode, and the helper rejects them (text_encoding). Iterative, so a
 * deeply nested (and otherwise rejected) value cannot overflow the stack.
 */
function unpairedSurrogates(raw: unknown, issues: ValidationIssue[]): void {
    // [value, path, key]: a set key is checked when its entry is popped, keeping document order.
    const pending: [unknown, string, string | undefined][] = [[raw, '$', undefined]];
    while (pending.length) {
        const [value, at, key] = pending.pop()!;
        if (key !== undefined && UNPAIRED_SURROGATE.test(key))
            issues.push({ path: at, message: 'contains an unpaired surrogate' });
        if (typeof value === 'string') {
            if (UNPAIRED_SURROGATE.test(value))
                issues.push({ path: at, message: 'contains an unpaired surrogate' });
        }
        else if (Array.isArray(value)) {
            for (let i = value.length - 1; i >= 0; i--)
                pending.push([value[i], `${at}[${i}]`, undefined]);
        }
        else if (value && typeof value === 'object') {
            const keys = Object.keys(value);
            for (let i = keys.length - 1; i >= 0; i--)
                pending.push([(value as Record<string, unknown>)[keys[i]!], `${at}.${keys[i]}`, keys[i]]);
        }
    }
}
/**
 * "dev:ino" of an existing file (bigint, so large NTFS file ids stay exact); undefined when unknown
 * or 0.
 */
async function fileIdentity(file: string): Promise<string | undefined> {
    try {
        const info = await fs.stat(file, { bigint: true });
        return info.ino ? `${info.dev}:${info.ino}` : undefined;
    }
    catch {
        return undefined;
    }
}
/** JSON.parse, with undefined (never a JSON value) for text that does not parse. */
function parseJson(text: string): unknown {
    try {
        return JSON.parse(text) as unknown;
    }
    catch {
        return undefined;
    }
}
/** True when a parsed JSON value nests no deeper than `limit` levels (a scalar is 0, `[]` is 1), computed iteratively. */
function withinJsonDepth(value: unknown, limit: number): boolean {
    const pending: [unknown, number][] = [[value, 0]];
    while (pending.length) {
        const [current, depth] = pending.pop()!;
        if (!current || typeof current !== 'object')
            continue;
        const next = depth + 1;
        if (next > limit)
            return false;
        for (const child of Array.isArray(current) ? current : Object.values(current as Record<string, unknown>))
            if (child && typeof child === 'object')
                pending.push([child, next]);
    }
    return true;
}
/** The source of cell `index`: a string or a list of strings (joined), as the helper accepts; else undefined. */
function notebookCellSource(notebook: unknown, index: number): string | undefined {
    if (!object(notebook) || !Array.isArray(notebook.cells) || index >= notebook.cells.length)
        return undefined;
    const cell: unknown = notebook.cells[index];
    if (!object(cell) || !own(cell, 'source'))
        return undefined;
    const source = cell.source;
    if (typeof source === 'string')
        return source;
    return Array.isArray(source) && source.every(part => typeof part === 'string') ? source.join('') : undefined;
}
/**
 * Validate a document against the workspace on disk.
 *
 * Every source is read as raw bytes from disk (never from an editor buffer), hashed like the
 * helper, and decoded strictly as UTF-8 only for quote checks. A tracked file whose reference
 * fingerprint (the published `verification.files` entry, or the panel's adoption `baseline` for
 * an unverified revision) no longer matches is *stale* rather than invalid. Fingerprints for
 * paths outside tracked(doc) are ignored.
 */
export async function validateWorkflow(raw: unknown, root: string, options: ValidateOptions = {}): Promise<{
    value?: ValidatedWorkflow;
    issues: ValidationIssue[];
}> {
    const structural = validateWorkflowStructure(raw);
    if (!structural.document)
        return { issues: structural.issues };
    const doc = structural.document;
    const issues = [...structural.issues];
    const readBytes = options.readBytes ?? readSourceBytes;
    const realRoot = await fs.realpath(root);
    const files = new Set<string>();
    const staleByRel = new Map<string, StaleFile>();
    const fingerprints = new Map<string, string>();
    const verified = !!doc.verification;
    const published = doc.verification?.files ?? {};
    const baseline = options.baseline;
    const reference = (rel: string): string | undefined => {
        if (verified)
            return own(published, rel) ? published[rel] : undefined;
        return baseline && own(baseline, rel) ? baseline[rel] : undefined;
    };
    const markStale = (rel: string, reason: StaleReason, real?: string): void => {
        if (!staleByRel.has(rel))
            staleByRel.set(rel, real ? { rel, real, reason } : { rel, reason });
    };
    // Evidence commonly cites several ranges in one file: read, hash and decode each file once,
    // releasing raw bytes and intermediate text as soon as parsed lines or notebook data exist.
    type Loaded = { ok: true; hash: string; bytes?: Uint8Array; text?: string | null; lines?: string[]; notebook?: { value: unknown } } | { ok: false; reason: ReadFailure };
    const cache = new Map<string, Promise<Loaded>>();
    const load = (real: string, hashOnly = false): Promise<Loaded> => {
        let entry = cache.get(real);
        if (!entry) {
            entry = readBytes(real, MAX_SOURCE_BYTES).then((bytes): Loaded => {
                if (bytes.length > MAX_SOURCE_BYTES)
                    return { ok: false, reason: 'too-large' };
                const hash = crypto.createHash('sha256').update(bytes).digest('hex');
                return hashOnly ? { ok: true, hash } : { ok: true, hash, bytes };
            }, (error): Loaded => ({ ok: false, reason: readFailure(error) }));
            cache.set(real, entry);
        }
        return entry;
    };
    const textOf = (loaded: Extract<Loaded, { ok: true }>): string | null => {
        if (loaded.text === undefined) {
            loaded.text = loaded.bytes !== undefined ? (decodeSourceText(loaded.bytes) ?? null) : null;
            loaded.bytes = undefined;
        }
        return loaded.text;
    };
    const realpathFailure = (error: unknown): 'missing' | 'unreadable' => {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable';
    };
    const staleReason = (failure: ReadFailure): StaleReason => failure === 'missing' ? 'missing' : failure === 'too-large' ? 'too-large' : 'unreadable';
    const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    const contained = (value: string): boolean => value === realRoot || value.startsWith(rootPrefix);
    // Compare owned files by device/inode identity so a symlinked artifact pointing to a
    // non-owned filename is recognized even when the target has a single hard link.
    const ownedIds = new Set((await Promise.all((options.ownedFiles ?? []).map(file => fileIdentity(file)))).filter((id): id is string => id !== undefined));
    /**
     * A tracked path that is not owned as written but reaches an MLView file: its realpath is owned
     * (a symlink into .mlview/, onto an artifact, or a case alias that realpath canonicalises), or
     * it is another name of an owned file (hard link).
     */
    const ownedTarget = async (real: string): Promise<boolean> =>
        isOwnedPath(path.relative(realRoot, real).split(path.sep).join('/')) || (ownedIds.size > 0 && ownedIds.has((await fileIdentity(real)) ?? ''));
    for (let i = 0; i < doc.evidence.length; i++) {
        const e = doc.evidence[i]!;
        const at = `$.evidence[${i}]`;
        if (path.isAbsolute(e.file)) {
            issues.push({ path: `${at}.file`, message: 'must be workspace-relative' });
            continue;
        }
        const candidate = path.resolve(realRoot, e.file);
        if (!contained(candidate)) {
            issues.push({ path: `${at}.file`, message: 'escapes the owning workspace' });
            continue;
        }
        if (staleByRel.has(e.file))
            continue;
        const expected = reference(e.file);
        let real: string;
        try {
            real = await fs.realpath(candidate);
        }
        catch (error) {
            const reason = realpathFailure(error);
            if (expected !== undefined) {
                markStale(e.file, reason);
                continue;
            }
            issues.push({ path: `${at}.file`, message: reason === 'missing' ? 'does not exist' : 'cannot be read' });
            continue;
        }
        if (!contained(real)) {
            issues.push({ path: `${at}.file`, message: 'escapes the owning workspace' });
            continue;
        }
        if (await ownedTarget(real)) {
            issues.push({ path: `${at}.file`, message: OWNED_EVIDENCE_MESSAGE });
            continue;
        }
        files.add(real);
        const loaded = await load(real);
        if (!loaded.ok) {
            if (expected !== undefined) {
                markStale(e.file, staleReason(loaded.reason), real);
                continue;
            }
            const message = loaded.reason === 'too-large' ? `exceeds the ${MAX_SOURCE_BYTES}-byte limit` : loaded.reason === 'not-regular' ? 'must identify a regular file' : loaded.reason === 'missing' ? 'does not exist' : 'cannot be read';
            issues.push({ path: `${at}.file`, message });
            continue;
        }
        fingerprints.set(e.file, loaded.hash);
        if (expected !== undefined && loaded.hash !== expected) {
            markStale(e.file, 'changed', real);
            continue;
        }
        // Like the helper, the resolved file's suffix decides: a cell is required for .ipynb
        // evidence and refused for every other file.
        const isNotebook = path.extname(real).toLowerCase() === '.ipynb';
        if (loaded.text === null) {
            if (expected !== undefined) {
                markStale(e.file, 'unreadable', real);
                continue;
            }
            issues.push({ path: `${at}.file`, message: 'cannot be decoded as UTF-8' });
            continue;
        }
        if (isNotebook ? loaded.notebook === undefined : loaded.lines === undefined) {
            const text = textOf(loaded);
            if (text === null) {
                if (expected !== undefined) {
                    markStale(e.file, 'unreadable', real);
                    continue;
                }
                issues.push({ path: `${at}.file`, message: 'cannot be decoded as UTF-8' });
                continue;
            }
            if (isNotebook) {
                const parsed = parseJson(text);
                loaded.notebook = { value: parsed !== undefined && withinJsonDepth(parsed, MAX_NOTEBOOK_DEPTH) ? parsed : undefined };
            }
            else {
                loaded.lines = splitLines(text);
            }
            loaded.text = undefined;
        }
        let lines: string[];
        if (isNotebook) {
            if (e.cell === undefined) {
                issues.push({ path: `${at}.cell`, message: 'notebook evidence requires a zero-based cell index' });
                continue;
            }
            const cellText = notebookCellSource(loaded.notebook!.value, e.cell);
            if (cellText === undefined) {
                issues.push({ path: `${at}.cell`, message: 'does not resolve to a notebook cell' });
                continue;
            }
            lines = splitLines(cellText);
        }
        else if (e.cell !== undefined) {
            issues.push({ path: `${at}.cell`, message: 'cell is only valid for .ipynb evidence' });
            continue;
        }
        else {
            lines = loaded.lines!;
        }
        if (e.endLine > lines.length) {
            issues.push({ path: `${at}.endLine`, message: 'is outside the cited source' });
            continue;
        }
        if (!quoteMatches(e.quote, lines, e.line, e.endLine))
            issues.push({ path: `${at}.quote`, message: 'does not exactly match the current LF-normalized lines' });
    }
    // Drop decoded buffers, lines, and notebooks before scanning inspectedFiles; keep only hashes and errors.
    for (const entry of cache.values()) {
        const loaded = await entry;
        if (loaded.ok) {
            loaded.bytes = undefined;
            loaded.text = undefined;
            loaded.lines = undefined;
            loaded.notebook = undefined;
        }
    }
    const cited = new Set(doc.evidence.map(e => e.file));
    const seen = new Set<string>();
    for (let i = 0; i < doc.coverage.inspectedFiles.length; i++) {
        const rel = doc.coverage.inspectedFiles[i]!;
        // MLView-owned entries are listed only: never read, fingerprinted or watched.
        if (isOwnedPath(rel) || cited.has(rel) || seen.has(rel))
            continue;
        seen.add(rel);
        const at = `$.coverage.inspectedFiles[${i}]`;
        if (path.isAbsolute(rel)) {
            issues.push({ path: at, message: `${rel} must be workspace-relative` });
            continue;
        }
        const abs = path.resolve(realRoot, rel);
        if (!contained(abs)) {
            issues.push({ path: at, message: `${rel} escapes the owning workspace` });
            continue;
        }
        const expected = reference(rel);
        // A published revision checks freshness only for files it fingerprinted.
        if (expected === undefined && verified)
            continue;
        let real: string;
        try {
            real = await fs.realpath(abs);
        }
        catch (error) {
            const reason = realpathFailure(error);
            if (expected !== undefined) {
                markStale(rel, reason);
                continue;
            }
            issues.push({ path: at, message: reason === 'missing' ? `${rel} does not exist` : `${rel} cannot be read` });
            continue;
        }
        if (!contained(real)) {
            issues.push({ path: at, message: `${rel} escapes the owning workspace` });
            continue;
        }
        // Another name for an MLView file is listed only, exactly like an owned spelling.
        if (await ownedTarget(real))
            continue;
        files.add(real);
        const loaded = await load(real, true);
        if (!loaded.ok) {
            if (expected !== undefined) {
                markStale(rel, staleReason(loaded.reason), real);
                continue;
            }
            // Larger inspected files are listed without a freshness fingerprint.
            if (loaded.reason === 'too-large')
                continue;
            const message = loaded.reason === 'not-regular' ? `${rel} must identify a regular file` : loaded.reason === 'missing' ? `${rel} does not exist` : `${rel} cannot be read`;
            issues.push({ path: at, message });
            continue;
        }
        fingerprints.set(rel, loaded.hash);
        if (expected !== undefined && loaded.hash !== expected)
            markStale(rel, 'changed', real);
    }
    if (issues.length)
        return { issues };
    const stale = [...staleByRel.values()].sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
    const sortedFingerprints: Record<string, string> = {};
    for (const rel of [...fingerprints.keys()].sort()) {
        Object.defineProperty(sortedFingerprints, rel, {
            value: fingerprints.get(rel)!,
            enumerable: true,
            writable: true,
            configurable: true
        });
    }
    return {
        value: {
            document: doc,
            files: [...files],
            staleFiles: stale.map(s => s.real ?? path.resolve(realRoot, s.rel)),
            stale,
            fingerprints: sortedFingerprints
        },
        issues
    };
}

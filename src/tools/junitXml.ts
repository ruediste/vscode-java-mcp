import { XMLParser } from 'fast-xml-parser';

export interface JUnitCase {
    className: string;
    name: string;
    status: 'passed' | 'failed' | 'errored' | 'skipped';
    message?: string;
    stackTrace?: string;
    timeSeconds?: number;
}

const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    textNodeName: '#text',
    isArray: name => ['testsuite', 'testcase', 'failure', 'error', 'skipped'].includes(name),
});

type XmlNode = Record<string, any>;

function textOf(node: unknown): string | undefined {
    if (node === undefined || node === null) {
        return undefined;
    }
    if (typeof node === 'string') {
        return node;
    }
    if (typeof node === 'object' && '#text' in (node as XmlNode)) {
        return String((node as XmlNode)['#text']);
    }
    return undefined;
}

function collectSuites(node: XmlNode | undefined, out: XmlNode[]): void {
    if (!node) {
        return;
    }
    for (const suite of (node.testsuite as XmlNode[] | undefined) ?? []) {
        out.push(suite);
        collectSuites(suite, out); // nested suites
    }
}

/** Parses Maven Surefire / Gradle / Ant style JUnit XML reports. */
export function parseJUnitXml(xml: string): JUnitCase[] {
    const doc = parser.parse(xml) as XmlNode;
    const suites: XmlNode[] = [];
    if (doc.testsuites) {
        collectSuites(doc.testsuites, suites);
    }
    collectSuites(doc, suites);

    const cases: JUnitCase[] = [];
    for (const suite of suites) {
        for (const tc of (suite.testcase as XmlNode[] | undefined) ?? []) {
            const failure = (tc.failure as XmlNode[] | undefined)?.[0];
            const error = (tc.error as XmlNode[] | undefined)?.[0];
            const problem = failure ?? error;
            const c: JUnitCase = {
                className: String(tc['@_classname'] ?? suite['@_name'] ?? ''),
                name: String(tc['@_name'] ?? ''),
                status: failure ? 'failed' : error ? 'errored' : tc.skipped ? 'skipped' : 'passed',
                timeSeconds: tc['@_time'] !== undefined ? Number(tc['@_time']) : undefined,
            };
            if (problem !== undefined) {
                const p = typeof problem === 'object' ? (problem as XmlNode) : {};
                const type = p['@_type'] ? String(p['@_type']) : undefined;
                const msg = p['@_message'] ? String(p['@_message']) : undefined;
                c.message = [type, msg].filter(Boolean).join(': ') || undefined;
                c.stackTrace = textOf(problem)?.trim();
            }
            cases.push(c);
        }
    }
    return cases;
}

export function truncateStackTrace(trace: string | undefined, maxLines = 15, maxChars = 2000): string | undefined {
    if (!trace) {
        return undefined;
    }
    let lines = trace.split(/\r?\n/);
    let omitted = 0;
    if (lines.length > maxLines) {
        omitted = lines.length - maxLines;
        lines = lines.slice(0, maxLines);
    }
    let out = lines.join('\n');
    if (out.length > maxChars) {
        out = out.slice(0, maxChars);
        omitted = Math.max(omitted, 1);
    }
    return omitted ? `${out}\n\t... (truncated)` : out;
}

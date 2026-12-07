import { DiagnosticSeverity } from 'vscode';
import { delimitedRows, hasHostnameInLogFilename, logFileReferences, maskCode, triviaSpans } from '../analysis';
import type { McmdIssue, ReviewDocument } from '../reviewer';

function missingHostname(file: string, source: string, index: number, reference: string): McmdIssue {
    const before = source.slice(0, index);
    const lines = before.split(/\r\n|\r|\n/);
    return {
        file, line: lines.length, column: lines[lines.length - 1].length + 1,
        length: reference.length, severity: DiagnosticSeverity.Error, rule: 'log-filename-hostname',
        message: 'The .log filename must include ${HOSTNAME}. Add it to the filename, for example ${HOSTNAME}_job.log.'
    };
}

export function reviewCodeLogFiles(file: string, source: string, code = source, offset = 0): McmdIssue[] {
    if (!/\.log\b/i.test(code)) { return []; }
    const issues: McmdIssue[] = [];
    const strings = triviaSpans(code).filter(span => span.kind === 'string');
    let prefix = '';
    for (const [index, span] of strings.entries()) {
        const previous = strings[index - 1];
        const between = previous ? maskCode(code.slice(previous.end, span.start)) : '';
        // Common MOCA filename expressions join static pieces and stack variables with ||.
        const joined = /^\s*\|\|(?:\s*(?:@@?\w+|sysdate)\s*\|\|)*\s*$/i.test(between);
        if (!joined) { prefix = ''; }
        const value = span.text.slice(1, -1);
        for (const reference of logFileReferences(value)) {
            const filename = reference.start === 0 ? prefix + reference.text : reference.text;
            if (!hasHostnameInLogFilename(filename)) {
                issues.push(missingHostname(file, source, offset + span.start + 1 + reference.start, reference.text));
            }
        }
        prefix += value;
    }
    return issues;
}

export function reviewCsvLogFiles(document: ReviewDocument, jobLogColumn = -1, integrator = false): McmdIssue[] {
    const source = document.getText();
    if (!/\.log\b/i.test(source)) { return []; }
    const issues: McmdIssue[] = [];
    let needsHeader = true;
    for (const row of delimitedRows(source, integrator)) {
        if (row.every(field => !field.text.trim())) { continue; }
        if (integrator && row.length === 1 && /^CSV__TAG__KLUDGE___TABLE_NAME\b/i.test(row[0].text.trim())) {
            needsHeader = true;
            continue;
        }
        if (needsHeader) { needsHeader = false; continue; }
        for (const [column, field] of row.entries()) {
            if (column === jobLogColumn) { continue; } // Covered by the required job logfile rule.
            for (const reference of logFileReferences(field.text)) {
                if (!hasHostnameInLogFilename(reference.text)) {
                    issues.push(missingHostname(document.fileName, source, field.start + reference.start, reference.text));
                }
            }
        }
    }
    return issues;
}

export function reviewShellLogFiles(document: ReviewDocument): McmdIssue[] {
    const source = document.getText();
    if (!/\.log\b/i.test(source)) { return []; }
    const issues: McmdIssue[] = [];
    const tokens = /#[^\r\n]*|(?:'[^'\r\n]*'|"(?:\\.|[^"\\\r\n])*"|[^\s"'=<>;|&()])+/g;
    for (const token of source.matchAll(tokens)) {
        if (token[0].startsWith('#')) { continue; }
        const unquoted = token[0].replace(/['"]/g, '');
        if (/\.log$/i.test(unquoted) && (!hasHostnameInLogFilename(unquoted) || /\\\$\{HOSTNAME\}/.test(unquoted))) {
            issues.push(missingHostname(document.fileName, source, token.index!, token[0]));
        }
    }
    return issues;
}

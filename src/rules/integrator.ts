import { DiagnosticSeverity } from 'vscode';
import { delimitedRows, type DelimitedField } from '../analysis';
import type { McmdIssue, ReviewDocument } from '../reviewer';
import { knownSpellingCorrection } from './spelling';

const tableMarker = /^CSV__TAG__KLUDGE___TABLE_NAME[ \t]+(\w+)$/i;
const orderColumns = ['ifd_id', 'ifd_ver', 'ifd_seg_id', 'ifd_fld_id', 'ifd_fld_ordr'];
const cursorColumns = ['eo_id', 'eo_ver', 'eo_seg_id', 'eo_fld_id', 'sql_crsr_col'];
const sourceColumns = ['ifd_id', 'ifd_ver', 'ifd_seg_id'];
const identifierColumns = new Map([
    ['sl_eo_def', 'eo_id'], ['sl_ifd_def', 'ifd_id'],
    ['sl_eo_seg', 'eo_seg_id'], ['sl_ifd_seg', 'ifd_seg_id'],
    ['sl_eo_fld', 'eo_fld_id'], ['sl_ifd_fld', 'ifd_fld_id']
]);
const identifierCorrections = new Map([
    ['requird', 'required'], ['manufaturedate', 'manufacturedate'], ['reciept', 'receipt']
]);
const commonAbbreviations = new Map([
    ['text', 'txt'], ['pick', 'pck'], ['line', 'lin'], ['bond', 'bnd'], ['name', 'nam'],
    ['date', 'dte'], ['user', 'usr'], ['lineno', 'linno'], ['short_desc', 'short_dsc']
]);

function isMissingLetter(expected: string, actual: string): boolean {
    if (expected.length !== actual.length + 1) { return false; }
    let index = 0;
    while (index < actual.length && expected[index] === actual[index]) { index++; }
    return expected.slice(index + 1) === actual.slice(index);
}

function looksLikeCursorTypo(field: string, cursor: string): boolean {
    const left = field.toLowerCase().split('_');
    const right = cursor.toLowerCase().split('_');
    if (left.length !== right.length) { return false; }
    const differences = left.map((word, index) => [word, right[index]]).filter(([a, b]) => a !== b);
    if (differences.length !== 1) { return false; }
    const [a, b] = differences[0];
    if (Math.min(a.length, b.length) < 3 || !/^[a-z]+$/.test(a) || !/^[a-z]+$/.test(b)) { return false; }

    // One missing letter can indicate a typo even without a repeated letter.
    // Keep common warehouse abbreviations outside the missing-letter check.
    if (isMissingLetter(a, b) && b !== commonAbbreviations.get(a)
        && cursor.toLowerCase() !== commonAbbreviations.get(field.toLowerCase())
        && (left.length > 1 || b.length >= 5)) { return true; }

    // For stand-alone substitutions, require an adjacent repeated letter.
    if (left.length === 1) {
        if (a.length !== b.length || a.length < 6) { return false; }
        const index = [...a].findIndex((letter, i) => letter !== b[i]);
        return a.slice(index + 1) === b.slice(index + 1)
            && (b[index] === b[index - 1] || b[index] === b[index + 1]);
    }

    // Keep the heuristic narrow for compact names and intentionally different aliases.
    // Focus on repeated-letter errors and adjacent transpositions.
    if (a.length === b.length) {
        const index = [...a].findIndex((letter, i) => letter !== b[i]);
        if (index + 1 < a.length
            && a.slice(0, index) + a[index + 1] + a[index] + a.slice(index + 2) === b) { return true; }
        const repeatedAt = (word: string) => word[index] === word[index - 1] || word[index] === word[index + 1];
        // phnnum and phhnum both repeat a letter at the changed position.
        return a.slice(index + 1) === b.slice(index + 1) && repeatedAt(a) && repeatedAt(b);
    }
    if (Math.abs(a.length - b.length) !== 1) { return false; }
    const [longer, shorter] = a.length > b.length ? [a, b] : [b, a];
    return [...longer].some((letter, index) => index > 0 && letter === longer[index - 1]
        && longer.slice(0, index) + longer.slice(index + 1) === shorter);
}

export function reviewIntegratorExport(document: ReviewDocument, spellingWords?: ReadonlySet<string>): McmdIssue[] {
    const text = document.getText();
    if (!/^\s*CSV__TAG__KLUDGE___TABLE_NAME\b/i.test(text)) { return []; }

    const issues: McmdIssue[] = [];
    const groups = new Map<string, Map<string, number>>();
    const ifdFields = new Set<string>();
    const cursorSources = new Map<McmdIssue, string>();
    let table = '';
    let header: number[] | undefined;
    let sourceIndexes: number[] = [];
    let identifierIndex = -1;
    let offset = 0, line = 1, lineStart = 0;
    const locate = (at: number) => {
        while (offset < at) {
            if (text[offset] === '\n' || (text[offset] === '\r' && text[offset + 1] !== '\n')) {
                line++;
                lineStart = offset + 1;
            }
            offset++;
        }
        return { line, column: at - lineStart + 1 };
    };

    const checkIdentifier = (cell: DelimitedField, column: string) => {
        const name = cell.text.trim();
        if (!name || spellingWords?.has(name.toLowerCase())) { return; }
        for (const match of name.matchAll(/(?:^|[_-])([a-z]+)(?=$|[_-])/gi)) {
            const word = match[1];
            const key = word.toLowerCase();
            const correction = knownSpellingCorrection(key) ?? identifierCorrections.get(key);
            if (!correction) { continue; }
            const start = cell.start + cell.text.search(/\S/) + match.index! + match[0].length - word.length;
            issues.push({
                file: document.fileName, ...locate(start), length: word.length,
                severity: DiagnosticSeverity.Warning,
                rule: 'slexp-suspicious-identifier-spelling',
                message: `${table}.${column} "${name}" looks like it contains a spelling error: "${word}" may mean "${correction}". Check the interface contract and its references before changing it.`
            });
        }
    };

    for (const row of delimitedRows(text, true)) {
        if (row.every(cell => !cell.text.trim())) { continue; }
        const marker = row.length === 1 ? tableMarker.exec(row[0].text.trim()) : null;
        if (marker) {
            table = marker[1].toLowerCase();
            header = undefined;
            identifierIndex = -1;
            continue;
        }
        const columns = table === 'sl_ifd_fld' ? orderColumns : table === 'sl_eo_col' ? cursorColumns : [];
        const identifierColumn = identifierColumns.get(table) ?? (table === 'sl_eo_col' ? 'sql_crsr_col' : undefined);
        if (!columns.length && !identifierColumn) { continue; }
        if (!header) {
            const names = row.map(cell => cell.text.trim().toLowerCase());
            header = columns.map(name => names.indexOf(name));
            sourceIndexes = table === 'sl_eo_col' ? sourceColumns.map(name => names.indexOf(name)) : [];
            identifierIndex = identifierColumn ? names.indexOf(identifierColumn) : -1;
            continue;
        }
        const beforeIdentifier = issues.length;
        if (identifierColumn && row[identifierIndex]) { checkIdentifier(row[identifierIndex], identifierColumn); }
        if (!columns.length) { continue; }
        if (header.some(index => index < 0 || index >= row.length)) { continue; }
        const [id, version, segment, field, value] = header.map(index => row[index].text.trim());
        if (!id || !version || !segment || !field) { continue; }
        const cell = row[header[4]];
        if (table === 'sl_eo_col') {
            if (issues.length === beforeIdentifier && !spellingWords?.has(value.toLowerCase()) && looksLikeCursorTypo(field, value)) {
                const issue: McmdIssue = {
                    file: document.fileName, ...locate(cell.start + cell.text.search(/\S/)), length: value.length,
                    severity: DiagnosticSeverity.Warning,
                    rule: 'slexp-suspicious-cursor-column-spelling',
                    message: `EO ${id} (version ${version}), segment ${segment}, field ${field} maps to sql_crsr_col "${value}". Possible spelling error. Verify whether the retrieval method returns "${value}" or "${field.toLowerCase()}".`
                };
                issues.push(issue);
                const source = sourceIndexes.map(index => row[index]?.text.trim());
                if (source.every(Boolean)) {
                    cursorSources.set(issue, JSON.stringify([...source, value.toLowerCase()]));
                }
            }
            continue;
        }
        const ifd = id, order = value;
        ifdFields.add(JSON.stringify([ifd, version, segment, field.toLowerCase()]));
        if (!/^\d+$/.test(order)) { continue; }
        const key = JSON.stringify([ifd, version, segment, order.replace(/^0+(?=\d)/, '')]);
        let fields = groups.get(key);
        if (!fields) {
            fields = new Map();
            groups.set(key, fields);
        }
        if (fields.has(field)) { continue; }
        const position = locate(cell.start + cell.text.search(/\S/));
        const first = fields.entries().next();
        if (!first.done) {
            const [firstField, firstLine] = first.value;
            issues.push({
                file: document.fileName, ...position, length: order.length,
                severity: DiagnosticSeverity.Warning,
                rule: 'slexp-duplicate-ifd-field-order',
                message: `IFD ${ifd} (version ${version}), segment ${segment}, field ${field} reuses ifd_fld_ordr ${order} from ${firstField} (line ${firstLine}). Assign a unique field order within this segment.`
            });
        }
        fields.set(field, position.line);
    }
    // An inbound column can legitimately differ from the EO name when the
    // explicitly referenced source IFD declares that exact column.
    return issues.filter(issue => !ifdFields.has(cursorSources.get(issue) ?? ''));
}

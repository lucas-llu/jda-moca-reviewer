import * as fs from 'fs';
import * as path from 'path';
import { DiagnosticSeverity } from 'vscode';
import nspell from 'nspell';
import { delimitedRows, maskCode, triviaSpans } from '../analysis';
import type { McmdIssue, ReviewDocument } from '../reviewer';

interface TextSpan {
    text: string;
    start: number;
    identifier?: boolean;
}

const knownTypos = new Map([
    ['recieve', 'receive'], ['recieved', 'received'], ['recieving', 'receiving'],
    ['seperate', 'separate'], ['occured', 'occurred'], ['sucessful', 'successful'],
    ['aggregration', 'aggregation']
]);

export function knownSpellingCorrection(word: string): string | undefined {
    return knownTypos.get(word);
}
const technicalWords = new Set('moca wms lpn lpns sscc ifd ifds csv ctl sql ddl xml jrxml xpath slexp jira vsix api apis url urls uri uris json yaml utc uuid sku skus utf hostname cdata poldat prtnum namespace'.split(' '));
const dictionaries = ['dictionary-en', 'dictionary-en-gb'];
let english: ReturnType<typeof nspell>[] | undefined;
const lookup = new Map<string, string | null>();

function nearbySpelling(word: string, dictionary: ReturnType<typeof nspell>): string {
    // One edit bounds the amount of work per unknown word during project review.
    if (word.length > 20 || !/^[a-z]+$/.test(word)) { return ''; }
    for (let i = 0; i < word.length; i++) {
        const prefix = word.slice(0, i), suffix = word.slice(i + 1);
        if (i + 1 < word.length) {
            const swap = prefix + word[i + 1] + word[i] + suffix.slice(1);
            if (dictionary.correct(swap)) { return swap; }
        }
        if (word.length > 3 && dictionary.correct(prefix + suffix)) { return prefix + suffix; }
    }
    for (let i = 0; i <= word.length; i++) {
        const prefix = word.slice(0, i), suffix = word.slice(i);
        for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
            if (i !== word.length && letter === word[i]) { continue; }
            const replacement = prefix + letter + suffix.slice(1);
            if (dictionary.correct(replacement)) { return replacement; }
            const inserted = prefix + letter + suffix;
            if (dictionary.correct(inserted)) { return inserted; }
        }
    }
    return '';
}

function englishSuggestion(word: string): string | null {
    if (lookup.has(word)) { return lookup.get(word)!; }
    english ??= dictionaries.map(name => {
        const directory = path.dirname(require.resolve(name));
        return nspell(fs.readFileSync(path.join(directory, 'index.aff')), fs.readFileSync(path.join(directory, 'index.dic')));
    });
    const result = english.some(dictionary => dictionary.correct(word)) ? null : nearbySpelling(word, english[0]);
    if (lookup.size >= 12000) { lookup.delete(lookup.keys().next().value!); }
    lookup.set(word, result);
    return result;
}

export function loadSpellingWords(workspaceRoot?: string): ReadonlySet<string> {
    if (!workspaceRoot) { return new Set(); }
    try {
        const content = fs.readFileSync(path.join(workspaceRoot, '.moca-reviewer', 'words.txt'), 'utf8');
        return new Set(content.split(/\r?\n/).map(line => line.trim().toLowerCase())
            .filter(word => /^(?:[a-z][a-z'-]*|[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+)$/.test(word)));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.warn('Code Reviewer could not read the project spelling dictionary.', error);
        }
        return new Set();
    }
}

export function isSpellingText(text: string): boolean {
    return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)
        && (text.match(/\ufffd/g)?.length ?? 0) <= Math.max(1, text.length / 100);
}

export function isSpellingPath(file: string): boolean {
    const segments = file.toLowerCase().split(/[\\/]/);
    const name = segments[segments.length - 1];
    return !segments.some(segment => ['.git', '.codegraph', 'node_modules', 'out', 'dist', '.moca-reviewer'].includes(segment))
        && !name.startsWith('._') && name !== '.gitkeep'
        && !/^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(name);
}

function englishLocale(value: string): boolean {
    return !value.trim() || /^(?:en(?:[-_][a-z0-9]+)*|english|(?:us|uk|gb)_english)$/i.test(value.trim());
}

function proseField(name: string): boolean {
    return /(?:^|[-_:])(?:description|desc|descr|dsc|shortdsc|lngdsc|longdsc|remarks?|comments?|title|caption|tooltip|label|text|message|msg|summary|help)(?:$|[-_])/i.test(name)
        && !/(?:^|[-_])(?:id|key|code|path|url|file|flag|type|len|length|expr|expression)(?:$|[-_])/i.test(name);
}

function csvSpans(source: string, integrator: boolean): TextSpan[] {
    const spans: TextSpan[] = [];
    let header: string[] = [];
    let proseColumns: number[] = [];
    let localeColumn = -1;
    for (const row of delimitedRows(source, integrator)) {
        if (row.every(field => !field.text.trim())) { continue; }
        if (integrator && /^\s*CSV__TAG__KLUDGE___TABLE_NAME\b/i.test(row[0].text)) {
            header = [];
            continue;
        }
        if (!header.length) {
            header = row.map(field => field.text.trim().toLowerCase().replace(/^\ufeff/, ''));
            proseColumns = header.flatMap((field, i) => proseField(field) ? [i] : []);
            localeColumn = header.findIndex(field => /^(?:locale(?:_id)?|language(?:_code)?|lang(?:_id)?)$/.test(field));
        } else if (localeColumn < 0 || englishLocale(row[localeColumn]?.text ?? '')) {
            for (const index of proseColumns) { if (row[index]) { spans.push(row[index]); } }
        }
    }
    return spans;
}

function codeSpans(source: string, offset: number): TextSpan[] {
    const mask = maskCode(source);
    const spans: TextSpan[] = [];
    const documentation = [...mask.matchAll(/\bcreate\s+db\s+documentation\b/gi)].map(match => {
        const start = match.index! + match[0].length;
        const stop = /[;|]|^[ \t]*\/[ \t]*\r?$/m.exec(mask.slice(start));
        return [start, stop ? start + stop.index : mask.length];
    });
    let previousProseEnd = -1;
    for (const span of triviaSpans(source)) {
        if (span.kind === 'comment') {
            if (!/^\/\*\s*(?:[+#]|PK\b)|^--\+/.test(span.text)) {
                spans.push({ text: span.text, start: offset + span.start });
            }
            continue;
        }
        const before = mask.slice(Math.max(0, span.start - 140), span.start);
        const assignment = /\b([a-z_][\w]*)\s*=\s*$/i.exec(before)?.[1];
        const concatenated = previousProseEnd >= 0 && /^\s*\|\|(?:\s*@@?\w+\s*\|\|)*\s*$/.test(
            source.slice(previousProseEnd, span.start));
        const columnComment = /\bcomment\s+on\s+(?:column|table)\s+[\w.$#]+\s+is\s*$/i.test(before);
        if (concatenated || columnComment || (assignment && (proseField(assignment) || (!/^table$/i.test(assignment)
            && documentation.some(([start, end]) => start < span.start && span.start < end))))) {
            spans.push({ text: span.text.slice(1, -1), start: offset + span.start + 1 });
            previousProseEnd = span.end;
        } else {
            previousProseEnd = -1;
        }
    }
    return spans;
}

function xmlSpans(source: string, commandFile: boolean): TextSpan[] {
    const spans: TextSpan[] = [];
    const stack: { name: string; prose: boolean; english: boolean }[] = [];
    const current = () => stack[stack.length - 1];
    const tokens = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<\?[\s\S]*?\?>|<\/?[a-z_!](?:"[^"]*"|'[^']*'|[^"'<>])*>|[^<]+|</gi;
    for (const match of source.matchAll(tokens)) {
        const value = match[0], index = match.index!, parent = current();
        if (value.startsWith('<!--')) {
            if (parent?.english !== false) { spans.push({ text: value.slice(4, -3), start: index + 4 }); }
        } else if (value.startsWith('<![CDATA[')) {
            if (parent?.english === false) { continue; }
            const body = value.slice(9, -3);
            if (parent?.name === 'local-syntax') { spans.push(...codeSpans(body, index + 9)); }
            else if (parent?.prose) { spans.push({ text: body, start: index + 9 }); }
        } else if (value.startsWith('</')) {
            const name = /^<\/([\w:-]+)/.exec(value)?.[1]?.toLowerCase();
            const last = stack.map(frame => frame.name).lastIndexOf(name ?? '');
            if (last >= 0) { stack.length = last; }
        } else if (/^<[a-z_]/i.test(value)) {
            const name = /^<([\w:-]+)/.exec(value)![1].toLowerCase();
            const local = name.split(':').pop()!;
            const attributes = [...value.matchAll(/([\w:-]+)\s*=\s*(["'])([\s\S]*?)\2/g)];
            const locale = attributes.find(attr => /^(?:xml:lang|lang|language|locale(?:_id)?)$/i.test(attr[1]));
            const english = locale ? englishLocale(locale[3]) : parent?.english !== false;
            if (english) {
                for (const attr of attributes.filter(attr => proseField(attr[1]))) {
                    const start = attr.index! + attr[0].indexOf(attr[2]) + 1;
                    spans.push({ text: attr[3], start: index + start });
                }
            }
            if (!/\/\s*>$/.test(value)) {
                stack.push({ name, english, prose: proseField(local) || /^(?:statictext|documentation)$/.test(local)
                    || (!!parent?.prose && /^(?:p|b|i|em|strong|span|br|li)$/.test(local)) });
            }
        } else if (value !== '<' && !value.startsWith('<') && parent?.english !== false) {
            if (commandFile && parent?.name === 'name' && stack[stack.length - 2]?.name === 'command'
                && /^\s*\w+\s+(?:lc|usr|pd)\b/i.test(value)) {
                spans.push({ text: value, start: index, identifier: true });
            } else if (parent?.name === 'local-syntax') { spans.push(...codeSpans(value, index)); }
            else if (parent?.prose) { spans.push({ text: value, start: index }); }
        }
    }
    return spans;
}

function yamlSpans(source: string): TextSpan[] {
    const spans: TextSpan[] = [];
    let blockIndent: number | undefined;
    for (const line of source.matchAll(/[^\r\n]+/g)) {
        const text = line[0], start = line.index!;
        const indent = /^[ \t]*/.exec(text)![0].length;
        if (!text.trim()) { continue; }
        if (blockIndent !== undefined && indent > blockIndent) {
            spans.push({ text, start });
            continue;
        }
        blockIndent = undefined;
        const property = /^[ \t]*(?:-[ \t]+)?["']?([\w.-]+)["']?[ \t]*:[ \t]*/.exec(text);
        if (property && proseField(property[1])) {
            const value = text.slice(property[0].length);
            if (/^[|>][0-9+-]*(?:\s|$)/.test(value)) { blockIndent = indent; }
            else { spans.push({ text: value, start: start + property[0].length }); }
        } else if (/^\s*#/.test(text)) {
            spans.push({ text, start });
        }
    }
    return spans;
}

function textSpans(source: string, extension: string): TextSpan[] {
    const integrator = extension === '.slexp' && /^\s*CSV__TAG__KLUDGE___TABLE_NAME\b/i.test(source);
    if (extension === '.csv' || integrator) { return csvSpans(source, integrator); }
    if (extension === '.yaml' || extension === '.yml') { return yamlSpans(source); }
    if (/^\s*<(?:\?xml\b|!--|!DOCTYPE\b|[\w:-]+[\s/>])/i.test(source)
        || ['.mcmd', '.mtrg', '.jrxml', '.xml'].includes(extension)) {
        return xmlSpans(source, extension === '.mcmd');
    }
    if (/^\.(?:tbl|tdoc|doc|ctl|sql|msql|idx|seq|trg|vw|sh|bat|ps1|js|ts|java|css|pof)$/.test(extension)) {
        const spans = codeSpans(source, 0);
        if (/^\.(?:ctl|sh|ps1|bat|js|ts|java)$/.test(extension)) {
            const marker = /^(?:\.(?:js|ts|java))$/.test(extension) ? '//' : extension === '.bat' ? '(?:rem\\s|::)' : '#(?![!\\s]*(?:include|use)\\b|!)';
            const mask = maskCode(source);
            for (const line of mask.matchAll(new RegExp(`^[ \\t]*${marker}[^\\r\\n]*`, 'gmi'))) {
                spans.push({ text: source.slice(line.index!, line.index! + line[0].length), start: line.index! });
            }
        }
        return spans;
    }
    return [{ text: source, start: 0 }];
}

function maskMachineTokens(text: string, identifier: boolean): string {
    const ignored = /(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>"']+|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|(?:\$\{\w+\}|\$\w+|[a-z]:|[\w.~-]+)?[\\/](?:[\w.~-]+[\\/])*[\w.~-]+|@@?[a-z_]\w*(?::\w+)?|\$[\w]+|\{\{[^}\r\n]+\}\}|\$\{[^}\r\n]+\}|%[\w]+%|&(?:#\w+|\w+);|\b[A-Z][A-Z0-9]+-\d+\b|[\p{L}\p{M}]*[^\x00-\x7f\p{P}\p{S}\p{Z}\s][\p{L}\p{M}]*/giu;
    const blank = (value: string) => value.replace(/[^\r\n]/g, ' ');
    const masked = text.replace(ignored, blank);
    if (identifier) { return masked; }
    return masked
        .replace(/\b[a-z][\w]*(?:_[\w]+|\.[a-z_$][\w$]*)+\b|\b(?:[a-z]+\d[\w]*|\d+[a-z][\w]*)\b/gi, blank)
        .replace(/<\/?[a-z][^>]*>/gi, blank);
}

export function reviewSpelling(document: ReviewDocument, words: ReadonlySet<string>): McmdIssue[] {
    const source = document.getText();
    if (!isSpellingText(source)) { return []; }
    const issues: McmdIssue[] = [];
    const starts = [0, ...[...source.matchAll(/\r\n|\r|\n/g)].map(match => match.index! + match[0].length)];
    const seen = new Set<number>();
    for (const span of textSpans(source, path.extname(document.fileName).toLowerCase())) {
        const text = maskMachineTokens(span.text.replace(/@author\b[^\r\n]*/gi, value => ' '.repeat(value.length)), !!span.identifier);
        for (const match of text.matchAll(/[a-z]+(?:['’][a-z]+)?/gi)) {
            const word = match[0], key = word.toLowerCase().replace(/’/g, "'");
            const correction = knownTypos.get(key);
            if (!correction && (word.length < 3 || technicalWords.has(key) || words.has(key)
                || (span.identifier && /^(?:lc|usr|pd)$/.test(key)))) { continue; }
            const candidate = correction ?? englishSuggestion(key);
            if (candidate === null) { continue; }
            const suggestion = word === word.toUpperCase() ? candidate.toUpperCase()
                : /^[A-Z][a-z]+$/.test(word) && candidate ? candidate[0].toUpperCase() + candidate.slice(1)
                    : candidate;
            const position = span.start + match.index!;
            if (seen.has(position)) { continue; }
            seen.add(position);
            let left = 0, right = starts.length;
            while (left + 1 < right) {
                const middle = (left + right) >>> 1;
                if (starts[middle] <= position) { left = middle; } else { right = middle; }
            }
            issues.push({
                file: document.fileName, line: left + 1, column: position - starts[left] + 1, length: word.length,
                severity: correction ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
                rule: correction ? 'spelling-known-typo' : 'spelling-unknown-word',
                message: suggestion ? `Spelling: "${word}". Suggested spelling: "${suggestion}".` : `Spelling: "${word}" is not in the dictionary.`
            });
        }
    }
    return issues;
}

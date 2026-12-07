import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import {
    McmdIssue,
    REVIEW_EXCLUDE_GLOB,
    REVIEW_INCLUDE_GLOBS,
    checkFileNameNoUpperCase,
    checkFileStructure,
    checkJrxmlMocaConnection,
    checkNameMatchesFile,
    checkNameNoUpperCase,
    getReviewKind,
    isReviewableFile,
    performMcmdReview,
    reviewDocument,
    validateGitBranchName
} from './reviewer';
import { performDatabaseReview } from './rules/database';
import { performCsvModuleReview } from './rules/csv';
import { performReportModuleReview } from './rules/report';
import { isSpellingPath, isSpellingText, loadSpellingWords, reviewSpelling } from './rules/spelling';

let diagnosticCollection: vscode.DiagnosticCollection;

function workspaceRootFor(document?: vscode.TextDocument): string | undefined {
    if (document) {
        const folder = vscode.workspace.getWorkspaceFolder?.(document.uri);
        if (folder) {
            return folder.uri.fsPath;
        }
    }
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

async function ensureValidBranch(workspaceRoot: string): Promise<boolean> {
    try {
        const branchName = await getGitBranchName(workspaceRoot);
        const issues = validateGitBranchName(branchName);
        if (issues.length > 0) {
            showIssuesInProblemsPanel(issues);
            return false;
        }
    } catch {
        // Branch behavior for non-Git/detached workspaces is deferred in the PRD.
    }
    return true;
}

async function findReviewableFiles(): Promise<vscode.Uri[]> {
    const groups = await Promise.all(
        REVIEW_INCLUDE_GLOBS.map(glob => vscode.workspace.findFiles(glob, REVIEW_EXCLUDE_GLOB))
    );
    const unique = new Map<string, vscode.Uri>();
    for (const uri of groups.flat()) {
        if (isReviewableFile(uri.fsPath)) {
            unique.set(uri.fsPath.toLowerCase(), uri);
        }
    }
    return [...unique.values()];
}

async function findProjectFiles(): Promise<vscode.Uri[]> {
    const files = new Map((await findReviewableFiles()).map(uri => [uri.fsPath, uri]));
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const root = folder.uri.fsPath;
        let candidates: vscode.Uri[];
        try {
            const paths = await runGitOutput(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], root);
            candidates = paths.split('\0').filter(Boolean).map(file => vscode.Uri.file(path.join(root, file)));
        } catch {
            candidates = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*'), REVIEW_EXCLUDE_GLOB);
        }
        for (const candidate of candidates) {
            if (isSpellingPath(candidate.fsPath)) { files.set(candidate.fsPath, candidate); }
        }
    }
    return [...files.values()];
}

function reviewTextDocument(document: vscode.TextDocument, words: ReadonlySet<string>): McmdIssue[] {
    if (!isSpellingText(document.getText())) { return []; }
    const issues = reviewDocument(document, words);
    if (isSpellingPath(document.fileName)) { issues.push(...reviewSpelling(document, words)); }
    return issues;
}

async function reviewFiles(files: readonly vscode.Uri[]): Promise<{ issues: McmdIssue[]; count: number }> {
    const allIssues: McmdIssue[] = [];
    const wordLists = new Map<string | undefined, ReadonlySet<string>>();
    let count = 0;
    for (const file of files) {
        let document: vscode.TextDocument;
        try {
            document = await vscode.workspace.openTextDocument(file);
        } catch {
            continue;
        }
        if (isSpellingText(document.getText())) {
            count++;
            const root = workspaceRootFor(document);
            if (!wordLists.has(root)) { wordLists.set(root, loadSpellingWords(root)); }
            allIssues.push(...reviewTextDocument(document, wordLists.get(root)!));
        }
    }
    return { issues: allIssues, count };
}

export function activate(context: vscode.ExtensionContext): void {
    console.log('Code Reviewer extension is now active!');
    diagnosticCollection = vscode.languages.createDiagnosticCollection('code-reviewer');
    context.subscriptions.push(diagnosticCollection);

    const reviewFileCommand = vscode.commands.registerCommand('code-reviewer.reviewFile', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showInformationMessage('No active editor found');
            return;
        }
        const document = editor.document;
        const kind = getReviewKind(document.fileName);
        if ((!kind && !isSpellingPath(document.fileName)) || !isSpellingText(document.getText())) {
            vscode.window.showInformationMessage('This file type or path is not in the Code Reviewer scope');
            return;
        }

        diagnosticCollection.clear();
        const workspaceRoot = workspaceRootFor(document);
        if (workspaceRoot && !(await ensureValidBranch(workspaceRoot))) {
            return;
        }
        const issues = reviewTextDocument(document, loadSpellingWords(workspaceRoot));
        if (workspaceRoot) {
            issues.push(...await csvChangeWarnings(workspaceRoot, undefined, document.fileName));
        }
        if (issues.length === 0) {
            vscode.window.showInformationMessage('No issues found in the current file!');
        } else {
            showIssuesInProblemsPanel(issues);
        }
    });

    const reviewProjectCommand = vscode.commands.registerCommand('code-reviewer.reviewProject', async () => {
        const workspaceRoot = workspaceRootFor();
        if (!workspaceRoot) {
            vscode.window.showInformationMessage('No workspace folder found');
            return;
        }
        diagnosticCollection.clear();
        if (!(await ensureValidBranch(workspaceRoot))) {
            return;
        }
        const files = await findProjectFiles();
        const { issues, count } = await reviewFiles(files);
        issues.push(...await csvChangeWarnings(workspaceRoot));
        if (issues.length === 0) {
            vscode.window.showInformationMessage(`No issues found in ${count} reviewable project files!`);
        } else {
            showIssuesInProblemsPanel(issues);
        }
    });

    const reviewByJiraCommand = vscode.commands.registerCommand('code-reviewer.reviewByJiraTicket', async () => {
        const ticket = await vscode.window.showInputBox({
            prompt: 'Enter Jira ticket number (e.g. SWIFTLEX-51198)',
            placeHolder: 'SWIFTLEX-12345',
            validateInput: value => value.trim().length === 0 ? 'Jira ticket number cannot be empty' : null
        });
        if (!ticket) {
            return;
        }
        const workspaceRoot = workspaceRootFor();
        if (!workspaceRoot) {
            vscode.window.showErrorMessage('No workspace folder found');
            return;
        }
        diagnosticCollection.clear();
        if (!(await ensureValidBranch(workspaceRoot))) {
            return;
        }

        let changedFiles: string[];
        try {
            changedFiles = await getGitChangedFiles(ticket.trim(), workspaceRoot);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            vscode.window.showErrorMessage(`Failed to search git history: ${message}`);
            return;
        }

        const reviewableFiles = changedFiles
            .filter(file => isReviewableFile(file) || isSpellingPath(file))
            .map(relativePath => vscode.Uri.file(path.join(workspaceRoot, relativePath)));
        const csvWarnings = await csvChangeWarnings(workspaceRoot, ticket.trim());
        if (reviewableFiles.length === 0 && csvWarnings.length === 0) {
            vscode.window.showInformationMessage(`No reviewable files found for ticket '${ticket.trim()}'`);
            return;
        }
        const { issues, count } = await reviewFiles(reviewableFiles);
        issues.push(...csvWarnings);
        if (issues.length === 0) {
            vscode.window.showInformationMessage(`No issues found in ${count} files for ticket '${ticket.trim()}'`);
        } else {
            showIssuesInProblemsPanel(issues);
        }
    });

    const reviewJrxmlCommand = vscode.commands.registerCommand('code-reviewer.reviewJrxml', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || getReviewKind(editor.document.fileName) !== 'jrxml') {
            vscode.window.showInformationMessage('This command only reviews .jrxml files');
            return;
        }
        diagnosticCollection.clear();
        const workspaceRoot = workspaceRootFor(editor.document);
        if (workspaceRoot && !(await ensureValidBranch(workspaceRoot))) {
            return;
        }
        const issues = reviewTextDocument(editor.document, loadSpellingWords(workspaceRoot));
        if (issues.length === 0) {
            vscode.window.showInformationMessage('No issues found in the .jrxml file!');
        } else {
            showIssuesInProblemsPanel(issues);
        }
    });

    context.subscriptions.push(reviewFileCommand, reviewProjectCommand, reviewByJiraCommand, reviewJrxmlCommand);
}

export function showIssuesInProblemsPanel(issues: McmdIssue[]): void {
    diagnosticCollection.clear();
    const issuesByFile = new Map<string, vscode.Diagnostic[]>();
    for (const issue of issues) {
        const fileKey = issue.file || '(workspace)';
        const line = Math.max(1, issue.line);
        const column = Math.max(1, issue.column);
        const range = new vscode.Range(line - 1, column - 1, line - 1, column - 1 + (issue.length ?? 1));
        const diagnostic = new vscode.Diagnostic(range, issue.message, issue.severity);
        diagnostic.code = issue.rule;
        const diagnostics = issuesByFile.get(fileKey) || [];
        diagnostics.push(diagnostic);
        issuesByFile.set(fileKey, diagnostics);
    }
    for (const [file, diagnostics] of issuesByFile) {
        if (file === '(workspace)') {
            const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
            if (workspaceFolder) {
                diagnosticCollection.set(workspaceFolder.uri, diagnostics);
            }
        } else {
            diagnosticCollection.set(vscode.Uri.file(file), diagnostics);
        }
    }
    vscode.window.showInformationMessage(`Found ${issues.length} code review issue(s). Check the Problems panel.`);
}

export function getGitBranchName(workspaceRoot: string): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workspaceRoot }, (error, stdout) => {
            if (error) {
                reject(new Error(`Git command failed: ${error.message}`));
                return;
            }
            resolve(stdout.trim());
        });
    });
}

export function parseGitChangedFilesOutput(stdout: string): string[] {
    if (stdout.includes('\0')) {
        return [...new Set(stdout.split('\0').filter(Boolean))];
    }
    return [...new Set(
        stdout.split('---FILE---')
            .flatMap(chunk => chunk.split(/\r?\n/))
            .map(file => file.trim())
            .filter(Boolean)
    )];
}

function runGitOutput(args: string[], workspaceRoot: string): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile(
            'git',
            args,
            { cwd: workspaceRoot, maxBuffer: 10 * 1024 * 1024 },
            (error, stdout) => {
                if (error) {
                    reject(new Error(`Git command failed: ${error.message}`));
                    return;
                }
                resolve(stdout);
            }
        );
    });
}

function parseGitStatusPaths(stdout: string): string[] {
    const paths: string[] = [];
    if (stdout.includes('\0')) {
        const records = stdout.split('\0');
        for (let i = 0; i < records.length; i++) {
            const entry = records[i];
            if (entry.length < 3) { continue; }
            paths.push(entry.slice(3));
            if (/[RC]/.test(entry.slice(0, 2))) { i++; }
        }
        return paths;
    }
    for (const line of stdout.split(/\r?\n/)) {
        const raw = line.length > 3 ? line.substring(3).trim() : '';
        if (!raw) {
            continue;
        }
        const renameIndex = raw.indexOf(' -> ');
        const target = renameIndex === -1 ? raw : raw.slice(renameIndex + 4).trim();
        if (target) {
            paths.push(target);
        }
    }
    return paths;
}

export async function csvChangeWarnings(workspaceRoot: string, ticket?: string, onlyFile?: string): Promise<McmdIssue[]> {
    const outputs = await Promise.all([
        runGitOutput(['diff', 'HEAD', '--name-only', '--diff-filter=MD', '--no-renames', '-z', '--'], workspaceRoot),
        ticket ? runGitOutput(['log', '--fixed-strings', `--grep=${ticket}`, '--format=',
            '--name-only', '--diff-filter=MD', '--no-renames', '--diff-merges=first-parent', '-z'], workspaceRoot) : Promise.resolve('')
    ]).catch(() => [] as string[]);
    const files = new Set(outputs.flatMap(output => output.split('\0')).filter(Boolean));
    return [...files].map(relative => path.resolve(workspaceRoot, relative))
        .filter(file => getReviewKind(file) === 'csv' && (!onlyFile || path.resolve(onlyFile) === file))
        .map(file => ({ file, line: 1, column: 1, severity: vscode.DiagnosticSeverity.Warning,
            message: 'Tracked CSV was modified or deleted: primary-key changes or record deletions require a matching unload file; verify unload coverage',
            rule: 'csv-change-requires-unload' }));
}

export async function getGitChangedFiles(ticket: string, workspaceRoot: string): Promise<string[]> {
    const [logOutput, statusOutput] = await Promise.all([
        runGitOutput([
            'log',
            '--fixed-strings',
            `--grep=${ticket}`,
            '--diff-merges=first-parent',
            '--name-only',
            '--no-renames',
            '--pretty=format:',
            '-z'
        ], workspaceRoot),
        runGitOutput(['status', '--porcelain', '-z', '--untracked-files=all'], workspaceRoot)
    ]);
    const files = new Set<string>();
    for (const relativePath of parseGitChangedFilesOutput(logOutput)) {
        if (fs.existsSync(path.join(workspaceRoot, relativePath))) {
            files.add(relativePath);
        }
    }
    for (const relativePath of parseGitStatusPaths(statusOutput)) {
        if (fs.existsSync(path.join(workspaceRoot, relativePath))) {
            files.add(relativePath);
        }
    }
    return [...files];
}

export const __test = {
    checkFileStructure,
    checkNameNoUpperCase,
    checkFileNameNoUpperCase,
    checkNameMatchesFile,
    validateGitBranchName,
    checkJrxmlMocaConnection,
    performMcmdReview,
    reviewDocument,
    performDatabaseReview,
    performCsvModuleReview,
    performReportModuleReview,
    getReviewKind,
    isReviewableFile,
    parseGitChangedFilesOutput,
    parseGitStatusPaths,
    getGitChangedFiles,
    csvChangeWarnings,
    findReviewableFiles,
    showIssuesInProblemsPanel
};

export function deactivate(): void {
    diagnosticCollection?.clear();
}

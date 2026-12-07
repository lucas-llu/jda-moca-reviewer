# JDA MOCA Code Reviewer

## Installation

### Install from a VSIX file

1. Download the `.vsix` asset from [GitHub Releases](https://github.com/lucas-llu/jda-moca-reviewer/releases/latest).
2. Open Visual Studio Code.
3. Open the Extensions view with `Ctrl+Shift+X`.
4. Select the `...` menu and choose **Install from VSIX...**.
5. Select the VSIX file and reload Visual Studio Code when prompted.

### Build from source

```bash
npm install
npm test
npm run compile
npx --yes @vscode/vsce@2.15.0 package --ignoreFile .github/vsix.ignore
```

The generated package is `code-reviewer-<version>.vsix`.

### Release downloads

Every published version is available on the [Releases page](https://github.com/lucas-llu/jda-moca-reviewer/releases). Version updates go through a pull request. After merging to `main`, GitHub Actions runs the tests, packages the extension and publishes the versioned VSIX. Existing releases are never overwritten.

## Usage

Open the Command Palette with `Ctrl+Shift+P` and run one of the following commands:

- **Code Reviewer: Review Current File** — check spelling in the active project text file and apply business rules where available.
- **Code Reviewer: Review Project** — check project text files, including files with no extension. In a Git workspace, spelling covers tracked and non-ignored untracked files. Generated and dependency directories are excluded.
- **Code Reviewer: Review by Jira Ticket** — enter a Jira key such as `SWIFTLEX-74319` to review matching committed changes, staged changes, unstaged changes, and untracked project files.
- **Code Reviewer: Review Current .jrxml File** — review the active JasperReport file specifically.

Issues are shown in VS Code's **Problems** panel. Errors block the review result; warnings are advisory and remain visible even when an explanatory comment is present.

### Spelling

The VSIX includes offline US and UK English dictionaries. Confirmed misspellings appear as Errors with a correction. Unknown words appear as Warnings and may include a suggestion. Each diagnostic highlights the word at its original location.

Spelling covers prose across project files, including custom MOCA command names, comments, descriptions, messages, CSV text columns, both XML and table-based `.slexp` exports, and table documentation. Fields with an explicit non-English locale are skipped. Recognized variables, machine fields, URLs and paths are excluded.

Add approved project terms to `.moca-reviewer/words.txt` at the workspace root, one word per line. The next review reloads the list. Approved terms apply within that workspace folder. Confirmed misspellings still report Errors.

To suppress a suspected `.slexp` cursor-column typo after verifying the mapping, add the complete cursor name to the same list, such as `ship_atn_name`. Cursor names match case-insensitively.

## What this extension reviews

This extension reviews JDA/Blue Yonder MOCA local customisations, including:

- **MOCA Commands and Triggers**: `.mcmd` structure, command naming, `lc`/`usr`/`pd` layer classification, BY policy guards, trigger single-command rules, copy markers, SQL complexity, DML usage, subqueries, View usage, division-by-zero protection, bind hints, and related command safety checks.
- **Database objects**: table, index, sequence, view, and database-trigger naming, prefixes, primary keys, CREATE/ALTER consistency, idempotency, ORCA registration, and index unload dependencies.
- **CSV and CTL data**: `cust_lvl`, `les_mls_cat` ranges, CSV/CTL dependencies, unload DELETE patterns, Config Action version checks, and post-install `mload_all` coverage.
- **Reports and Labels**: `.jrxml` report naming and `MOCA_REPORT_CONNECTION` safety, plus `.pof` label naming and `rpt_id` consistency.
- **Integrator exports** — warns about duplicate IFD field order values and possible typos in EO cursor column mappings and EO/IFD identifiers in table-based `.slexp` exports.
- **Git/Jira workflow**: branch-name validation, ticket-based file selection, rename/delete handling, and duplicate-file removal.

Rules that require external evidence—such as QA/DBA approval, SQL execution-plan analysis, representative-data performance testing, or whether a command is called by Web UI/IFD—remain manual review items and are not generated as plugin diagnostics.

## Supported project paths

The current routing recognizes these project locations:

- `les/db/ddl/**/Tables`
- `les/db/ddl/**/Indexes`
- `les/db/ddl/**/Sequences`
- `les/db/ddl/**/Views`
- `les/db/ddl/**/Triggers`
- `les/db/data/**`
- `les/labels/z140xiII` and `les/reports/z140xiII`
- `postinstall/**` `isccustom*.sh` scripts

## Development

```bash
npm install
npm test
npm run lint
npm run compile
npx --yes @vscode/vsce package
```

The extension currently exposes the automatic-review settings in its manifest for future integration; the active workflow is command-driven through the Command Palette.

## License

MIT

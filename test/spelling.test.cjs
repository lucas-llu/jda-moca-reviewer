'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isSpellingPath, loadSpellingWords, reviewSpelling } = require('../out/rules/spelling.js');
const extension = require('../out/extension.js');
const mock = global.__vscodeMock;
const document = (fileName, text) => ({ fileName, uri: mock.vscode.Uri.file(fileName), getText: () => text });

const formats = [
    ['list_lc_recieve.mcmd', '<command><name>list lc recieve</name><description>Receive an LPN</description></command>', 1],
    ['sample.mcmd', '<command><description>Recieve</description><documentation><remarks><![CDATA[<p>Recieve</p>]]></remarks></documentation><local-syntax><![CDATA[/* Recieve */\npublish data where msg = "Recieve " || @value || "recieve" and polcod = "recieve" and filename="/recieve/file.txt"]]></local-syntax></command>', 5],
    ['sample.mtrg', '<trigger><local-syntax><![CDATA[-- Recieve\nget lc stock]]></local-syntax></trigger>', 1],
    ['sample.csv', 'locale_id,"mls_text",policy_id\r\n"US_ENGLISH","First ""line"".\r\nRecieve stock.",recieve\r\nfr-FR,"Recieve",recieve\r\nEN-GB,"Colour is recognised.",recieve', 1],
    ['sample.csv', 'dsc,wh_id\nRecieve,RECIEVE\n', 1],
    ['sample.slexp', "CSV__TAG__KLUDGE___TABLE_NAME example\nSL_VERSION,alg_id,alg_descr,code\n2018.1,'recieve','Recieve stock','publish data\nwhere x=1'\n\nCSV__TAG__KLUDGE___TABLE_NAME example\nSL_VERSION,ifd_id,evt_descr\n2018.1,'recieve','Recieve stock'\n", 2],
    ['sample.slexp', '<export><event id="recieve" description="Recieve stock"/><description xml:lang="de">Recieve stock</description><!-- Recieve --></export>', 2],
    ['sample.tbl', '/* Recieve */\ncreate db documentation\n where table = "recieve"\n   and field = "Recieve stock"\n/\npublish data where polcod = "recieve"', 2],
    ['sample.sql', "COMMENT ON COLUMN sample.recieve IS 'Recieve stock';", 1],
    ['sample.ctl', '#include <recieve.h>\n# Recieve stock\n/* Recieve */', 2],
    ['sample.jrxml', '<jasperReport><staticText><text><![CDATA[Recieve stock]]></text></staticText><textField><textFieldExpression><![CDATA[$F{recieve}]]></textFieldExpression></textField></jasperReport>', 1],
    ['sample.yaml', 'recieve: recieve\n# Recieve stock\ndescription: |\n  Recieve stock\nname: recieve\n', 2],
    ['sample.mcmd', '<command><documentation><remarks>Recieve stock\n@author Recieve Example</remarks></documentation></command>', 1],
    ['README', 'Recieve an LPN. See https://example.invalid/recieve or ./docs/recieve.txt. @recieve poldat.polval SWIFTLEX-72952', 1],
    ['unknown.extension', 'Recieve stock.', 1],
    ['binary', 'Recieve\0stock', 0]
];
for (const [file, text, count] of formats) {
    test(`spelling in ${file} with ${count} hits (${text.slice(0, 34)})`, () => {
        const issues = reviewSpelling(document(file, text), new Set());
        assert.equal(issues.length, count, JSON.stringify(issues));
        for (const issue of issues) {
            assert.equal(issue.rule, 'spelling-known-typo');
            assert.match(issue.message, /Suggested spelling: "receive"/i);
            assert.match(text.split(/\r\n|\r|\n/)[issue.line - 1].slice(issue.column - 1, issue.column - 1 + issue.length), /^recieve$/i);
        }
    });
}

test('unknown words warn and custom words stay isolated by workspace', t => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'moca-words-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const dictionary = path.join(temp, 'project', '.moca-reviewer');
    fs.mkdirSync(dictionary, { recursive: true });
    fs.writeFileSync(path.join(dictionary, 'words.txt'), 'frobulate\nrecieve\n');
    const source = document('README', 'Frobulate. Recieve. Colour and color.');
    const inside = reviewSpelling(source, loadSpellingWords(path.dirname(dictionary)));
    assert.deepEqual(inside.map(issue => issue.severity), [0]);
    const outside = reviewSpelling(source, loadSpellingWords(temp));
    assert.deepEqual(outside.map(issue => issue.severity), [1, 0]);
    assert.equal(isSpellingPath(path.join(dictionary, 'words.txt')), false);
    const typo = reviewSpelling(document('README', 'Shipmnt'), new Set())[0];
    assert.equal(typo.severity, 1);
    assert.match(typo.message, /"shipment"/i);
});

test('current, project and Jira commands spell-check text outside MOCA review types', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moca-spelling-git-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '-b', 'develop');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    const integratorFile = path.join(root, 'test.slexp');
    fs.writeFileSync(integratorFile, '<event description="Recieve the shipment"/>');
    git('add', 'test.slexp');
    git('commit', '-m', 'SWIFTLEX-42 update the export');
    const plainFile = path.join(root, 'NOTES');
    fs.writeFileSync(plainFile, 'Recieve stock');
    fs.writeFileSync(path.join(root, 'asset.bin'), '\x00Recieve');
    const previous = { ...mock.vscode.workspace };
    const windowPrevious = { ...mock.vscode.window };
    t.after(() => {
        Object.assign(mock.vscode.workspace, previous);
        Object.assign(mock.vscode.window, windowPrevious);
        mock.reset();
    });
    mock.reset();
    Object.assign(mock.vscode.workspace, {
        workspaceFolders: [{ uri: mock.vscode.Uri.file(root) }],
        openTextDocument: async uri => document(uri.fsPath, fs.readFileSync(uri.fsPath, 'utf8'))
    });
    mock.vscode.window.showInputBox = async () => 'SWIFTLEX-42';
    mock.vscode.window.activeTextEditor = { document: document(plainFile, 'Recieve stock') };
    extension.activate({ subscriptions: [] });
    const call = name => mock.state.commands.find(command => command.id === `code-reviewer.${name}`).callback();
    const entries = mock.state.collections[0].entries;
    await call('reviewFile');
    assert.deepEqual(entries.get(plainFile)[0].range.end, { line: 0, character: 7 });
    await call('reviewProject');
    assert.equal(entries.get(integratorFile)[0].code, 'spelling-known-typo');
    assert.equal(entries.get(plainFile)[0].code, 'spelling-known-typo');
    assert.equal(entries.has(path.join(root, 'asset.bin')), false);
    fs.unlinkSync(plainFile);
    fs.unlinkSync(path.join(root, 'asset.bin'));
    await call('reviewByJiraTicket');
    assert.deepEqual([...entries.keys()], [integratorFile]);
});

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { reviewDocument, getReviewKind } = require('../out/reviewer');
const { loadSpellingWords } = require('../out/rules/spelling');

const marker = 'CSV__TAG__KLUDGE___TABLE_NAME';
const header = 'SL_VERSION,ifd_id,ifd_ver,ifd_seg_id,ifd_fld_id,ifd_fld_descr,ifd_fld_ordr,ifd_fld_sql_ordr';
const block = (...rows) => [`${marker} sl_ifd_fld`, header, ...rows].join('\r\n');
const row = (field, order, { ifd = 'LC-TEST', version = '0230', segment = 'DETAIL', description = '', sqlOrder = '563' } = {}) =>
    `2022.1,'${ifd}','${version}','${segment}','${field}','${description}','${order}','${sqlOrder}'`;
const review = (text, fileName = 'sample.slexp') => reviewDocument({ fileName, getText: () => text });

test('reports field order conflicts across repeated sections and highlights the order', () => {
    const text = '\ufeff' + [block(row('FIELD_A', '563')), block(row('FIELD_B', '0563')), block(row('FIELD_B', '563'))].join('\r\n\r\n');
    assert.equal(getReviewKind('sample.SLEXP'), 'slexp');
    const issues = review(text, 'sample.SLEXP');
    assert.equal(issues.length, 1);
    const [issue] = issues;
    assert.equal(issue.severity, 1);
    assert.equal(issue.rule, 'slexp-duplicate-ifd-field-order');
    assert.match(issue.message, /LC-TEST .*0230.*DETAIL.*FIELD_B.*0563.*FIELD_A \(line 3\)/);
    assert.equal(issue.line, 7);
    assert.equal(text.split('\r\n')[issue.line - 1].slice(issue.column - 1, issue.column - 1 + issue.length), '0563');
});

test('allows reuse in another IFD, version, segment, or for the same field', () => {
    const text = block(
        row('FIELD_A', '563'), row('FIELD_A', '563'),
        row('FIELD_B', '563', { ifd: 'LC-OTHER' }),
        row('FIELD_B', '563', { version: '0240' }),
        row('FIELD_B', '563', { segment: 'HEADER' }),
        row('FIELD_B', '564'), row('FIELD_C', ''), row('FIELD_D', ''), row('FIELD_E', 'unknown')
    );
    assert.deepEqual(review(text), []);
});

test('uses header names, preserves multiline quotes, and skips other tables', () => {
    const other = [`${marker} sl_ifd_seg`, header, row('FIELD_Z', '563')].join('\r\n');
    const original = block(row('FIELD_A', '563', { description: `value, and Bob''s note\r\n${marker} sl_ifd_seg` }));
    const reordered = [`${marker} SL_IFD_FLD`, 'IFD_FLD_ORDR,IFD_ID,IFD_VER,IFD_FLD_ID,IFD_SEG_ID', '"563","LC-TEST","0230","FIELD_B","DETAIL"'].join('\r\n');
    const issues = review([original, other, reordered].join('\r\n'));
    assert.equal(issues.length, 1);
    assert.match(issues[0].message, /FIELD_B.*FIELD_A \(line 4\)/);
    assert.equal(issues[0].column, 2);
});

test('ignores unsupported exports or sections with missing columns', () => {
    assert.deepEqual(review('<export><field ifd_fld_ordr="563"/></export>'), []);
    assert.deepEqual(review(`${marker} sl_ifd_fld\nifd_id,ifd_fld_ordr\nLC-TEST,563\nLC-TEST,563`), []);
});

test('processes all rows independently of the export software version column', () => {
    const text = block(row('FIELD_A', '563'), row('FIELD_B', '563').replace(/^2022.1/, '2020.1'));
    assert.equal(review(text).length, 1);
});

const cursorBlock = (...rows) =>
    [`${marker} sl_eo_col`, 'sql_crsr_col,eo_seg_id,eo_id,eo_fld_id,eo_ver', ...rows].join('\r\n');

test('flags suspicious cursor spelling even when every mapping uses the same name', () => {
    const text = [
        cursorBlock("'ship_attn_phhnum','BT_CUST','LC-TEST','SHIP_ATTN_PHNNUM','0230'"),
        cursorBlock('"ship_attn_phhnum","ST_CUST","LC-TEST","SHIP_ATTN_PHNNUM","0230"'),
        block(row('FIELD_A', '563'), row('FIELD_B', '563'))
    ].join('\r\n\r\n');
    const issues = review(text);
    assert.deepEqual(issues.map(issue => issue.rule), [
        'slexp-suspicious-cursor-column-spelling', 'slexp-suspicious-cursor-column-spelling', 'slexp-duplicate-ifd-field-order'
    ]);
    for (const issue of issues.slice(0, 2)) {
        assert.equal(issue.severity, 1);
        assert.match(issue.message, /Possible spelling error.*ship_attn_phnnum/);
        assert.equal(text.split('\r\n')[issue.line - 1].slice(issue.column - 1, issue.column - 1 + issue.length), 'ship_attn_phhnum');
    }
});

test('warns on a transposed or missing repeated letter and accepts independent aliases', () => {
    const text = cursorBlock(
        'ship_attn_pnhnum,BT_CUST,LC-TEST,SHIP_ATTN_PHNNUM,0230',
        'ship_attn_phnum,BT_CUST,LC-TEST,SHIP_ATTN_PHNNUM,0230',
        'Ship_Attn_Phnnum,BT_CUST,LC-TEST,SHIP_ATTN_PHNNUM,0230',
        'phone_number,BT_CUST,LC-TEST,SHIP_ATTN_PHNNUM,0230',
        'inv_attr_str14,BT_CUST,LC-TEST,INV_ATTR_STR13,0230',
        'ship_attn_phtnum,BT_CUST,LC-TEST,SHIP_ATTN_PHNNUM,0230',
        'pick_attn_phhnum,BT_CUST,LC-TEST,SHIP_ATTN_PHNNUM,0230',
        ',BT_CUST,LC-TEST,SHIP_ATTN_PHNNUM,0230'
    );
    assert.deepEqual(review(text).map(issue => issue.line), [3, 4]);
});

test('flags a doubled-letter substitution in a stand-alone cursor identifier', () => {
    const text = cursorBlock(
        'adryyp,WAREHOUSE_ADDRESS,LC-TEST,ADRTYP,0230',
        'adryyp,CARRIER_ADDRESS,LC-OTHER,ADRTYP,0230',
        'adrtyp,WAREHOUSE_ADDRESS,LC-CORRECT,ADRTYP,0230',
        'addrtype,WAREHOUSE_ADDRESS,LC-ALIAS,ADRTYP,0230',
        'adrcod,WAREHOUSE_ADDRESS,LC-DIFFERENT,ADRTYP,0230',
        'shipp,HEADER,LC-SHORT,SHIPT,0230'
    );
    const issues = review(text);
    assert.deepEqual(issues.map(issue => [issue.rule, issue.line, issue.column, issue.length]), [3, 4].map(line =>
        ['slexp-suspicious-cursor-column-spelling', line, 1, 6]));
    assert.ok(issues.every(issue => issue.severity === 1 && issue.message.includes('"adrtyp"')));
});

test('flags three-letter cursor spelling differences and honors the full name in the local vocabulary', t => {
    const text = [
        cursorBlock(
            'SHIP_ATN_NAME,CARRIER_ADDRESS,LC-TEST,SHIP_ATTN_NAME,0230',
            'ship_att_phnnum,WAREHOUSE_ADDRESS,LC-TEST,SHIP_ATTN_PHNNUM,0230',
            'ship_ab_name,HEADER,LC-TEST,SHIP_AAB_NAME,0230'
        ),
        block(row('FIELD_A', '563'), row('FIELD_B', '563'))
    ].join('\r\n\r\n');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moca-integrator-words-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const folder = path.join(root, '.moca-reviewer');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'words.txt'), 'Ship_Atn_Name\natt\n');
    const document = { fileName: path.join(root, 'sample.slexp'), getText: () => text };
    assert.deepEqual(reviewDocument(document).map(issue => issue.line), [3, 4, 10]);
    assert.deepEqual(reviewDocument(document, loadSpellingWords(root)).map(issue => issue.line), [4, 10]);
});

test('checks ordinary missing letters while accepting conventional aliases', () => {
    const text = cursorBlock(
        'rpt_rtqty,DETAIL,LC-TEST,RPT_RTSQTY,0230',
        'unqty,DETAIL,LC-TEST,UNTQTY,0230',
        'lotnum,DETAIL,LC-TEST,LOT_NUM,0230',
        'line_nam,DETAIL,LC-TEST,LINE_NAME,0230',
        'lpn_txt,DETAIL,LC-TEST,LPN_TEXT,0230',
        'close_dte,DETAIL,LC-TEST,CLOSE_DATE,0230',
        'usr_id,DETAIL,LC-TEST,USER_ID,0230',
        'linno,DETAIL,LC-TEST,LINENO,0230',
        'pick_cnt,DETAIL,LC-TEST,PCK_CNT,0230',
        'details_required,DETAIL,LC-TEST,DETAILS_REQUIRD,0230'
    );
    assert.deepEqual(review(text).map(issue => [issue.line, issue.rule]), [3, 4].map(line =>
        [line, 'slexp-suspicious-cursor-column-spelling']));
});

test('honors an exact source IFD field only in the referenced version and segment', () => {
    const text = [
        `${marker} sl_eo_col`,
        'sql_crsr_col,eo_seg_id,eo_id,eo_fld_id,eo_ver,ifd_id,ifd_ver,ifd_seg_id',
        'trnnam,DETAIL,LC-TEST,TRANNAM,0230,LC-TEST,0230,DETAIL',
        'trnnam,DETAIL,LC-TEST,TRANNAM,0230,LC-TEST,0240,DETAIL',
        'trnnam,DETAIL,LC-TEST,TRANNAM,0230,LC-TEST,0230,HEADER',
        block(row('TRNNAM', '12'))
    ].join('\r\n');
    assert.deepEqual(review(text).map(issue => issue.line), [4, 5]);
});

test('highlights known typo tokens in definitions even when the mapping agrees', () => {
    const text = [
        [`${marker} sl_eo_fld`, 'eo_fld_id', '"  DETAILS_REQUIRD"'].join('\r\n'),
        block(row('DETAILS_REQUIRD', '20'), row('MANUFATUREDATE', '21')),
        [`${marker} sl_eo_seg`, 'eo_seg_id', 'RECIEVED_INVENTORY'].join('\r\n'),
        [`${marker} sl_ifd_def`, 'ifd_id', 'LC-RECIEVED-INV'].join('\r\n'),
        cursorBlock('details_requird,DETAIL,LC-TEST,DETAILS_REQUIRD,0230',
            'manufacturedate,DETAIL,LC-TEST,MANUFATUREDATE,0230',
            'ordnum,DETAIL,LC-TEST,ORDNUM,0230')
    ].join('\r\n\r\n');
    const issues = review(text);
    const lines = text.split('\r\n');
    assert.deepEqual(issues.map(issue => lines[issue.line - 1].slice(issue.column - 1, issue.column - 1 + issue.length).toLowerCase()),
        ['requird', 'requird', 'manufaturedate', 'recieved', 'recieved', 'requird']);
    assert.ok(issues.every(issue => issue.rule === 'slexp-suspicious-identifier-spelling' && issue.severity === 1));
    const filtered = reviewDocument({ fileName: 'sample.slexp', getText: () => text },
        new Set(['details_requird', 'lc-recieved-inv']));
    assert.equal(filtered.length, 2);
});

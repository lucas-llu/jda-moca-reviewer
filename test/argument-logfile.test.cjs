'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reviewDocument } = require('../out/reviewer');

const command = (syntax, argumentsXml = '') => ['<command>', '<name>process lc probe</name>',
    '<description>Probe</description>', '<type>Local Syntax</type>', argumentsXml,
    '<local-syntax><![CDATA[', syntax, ']]></local-syntax>', '</command>'].join('\n');
const review = (fileName, source) => reviewDocument({ fileName, getText: () => source });
const pick = (issues, rule) => issues.filter(issue => issue.rule === rule);

test('reports the later argument declaration, including case variants and mixed XML tags', () => {
    const text = command('publish data where wh_id=@wh_id', [
        '<argument name="wh_id" datatype="string">Warehouse</argument>',
        '<argument datatype="string" name=\'WH_ID\'/>',
        '<argument name="client_id" datatype="string"/>',
        '<argument name="wh_id"/>'
    ].join('\n'));
    const issues = pick(review('process_lc_probe.mcmd', text), 'duplicate-command-argument');
    assert.deepEqual(issues.map(i => [i.line, i.severity]), [[6, 0], [8, 0]]);
    assert.ok(issues.every(i => i.message.includes('line 5')));
});

test('ignores argument-shaped text in comments, CDATA, and separate XML attributes', () => {
    const text = command(`publish data where msg='<argument name="wh_id"/>' and wh_id=@wh_id\n|\npublish data where wh_id=@wh_id`, [
        '<argument name="wh_id"/>',
        '<!-- <argument name="wh_id"/> -->',
        `<argument description='mentions name="wh_id"' name="client_id"/>`,
        `<example value='<argument name="wh_id"/>'/>`,
        '<arguments><argument name="ordnum"/></arguments>'
    ].join('\n'));
    assert.equal(pick(review('process_lc_probe.mcmd', text), 'duplicate-command-argument').length, 0);
});

test('checks .log references and MOCA concatenation in executable string literals', () => {
    for (const [expression, expected] of [
        ["'./log/job.log'", 1],
        ["'./log/${HOSTNAME}/job.log'", 1],
        ["'./log/' || '${HOSTNAME}_' || @pack_id || '_error.log'", 0],
        ["'${HOSTNAME}/' || @pack_id || '_error.log'", 1],
        ["'AMTS_' || @ctnnum || '_' || sysdate || '.log'", 1],
        ["'${HOSTNAME}_' || @ctnnum || '.LOG'", 0],
        ["'C:\\log\\monthly report.log'", 1],
        ["'C:\\log\\${HOSTNAME}_monthly report.log'", 0],
        ["'job.log.bak'", 0],
        ["'$HOSTNAME-job.log'", 1]
    ]) {
        const issues = pick(review('process_lc_probe.mcmd', command('publish data where filename = ' + expression)), 'log-filename-hostname');
        assert.equal(issues.length, expected, expression);
        assert.ok(issues.every(issue => issue.severity === 0));
    }
    const comments = command("/* 'missing.log' */ publish data where x=1 -- 'old.log'");
    assert.equal(pick(review('process_lc_probe.mcmd', comments), 'log-filename-hostname').length, 0);
});

test('checks shell and CTL log paths and skips shell comments', () => {
    const shell = [
        'export LOG=${LESDIR}/log/isc_app_${current_time}.log',
        'export GOOD="${LESDIR}/log/${HOSTNAME}_isc_app.log"',
        'export BAD="${LESDIR}/log/${HOSTNAME}/isc app.log"',
        '# outdated.log',
        'echo test >> "$LESDIR/log/plain.log"'
    ].join('\n');
    assert.deepEqual(pick(review('rpmbuild/isccustom.sh', shell), 'log-filename-hostname').map(i => i.line), [1, 3, 5]);
    const ctl = "publish data where filename='sample.log'";
    assert.equal(pick(review('/repo/les/db/data/load/lc/safetoload/sample.ctl', ctl), 'log-filename-hostname').length, 1);
});

test('reports CSV .log fields at the actual filename row and avoids duplicate job diagnostics', () => {
    const csv = 'id,description,path\r\n1,"first\r\nsecond",/logs/issue.log\r\n2,valid,/logs/${HOSTNAME}_ok.log';
    const found = pick(review('/repo/sample.csv', csv), 'log-filename-hostname');
    assert.deepEqual(found.map(i => [i.line, i.length, i.severity]), [[3, '/logs/issue.log'.length, 0]]);
    const path = '/repo/les/db/data/load/lc/bootstraponly/job_definition/lc_sample.csv';
    const job = 'job_id,log_file\nSAMPLE,$LESDIR/log/${HOSTNAME}/job.log';
    const issues = review(path, job);
    assert.equal(pick(issues, 'job-logfile-hostname').length, 1);
    assert.equal(pick(issues, 'log-filename-hostname').length, 0);
});

test('scans Integrator export data and standalone SQL or table scripts', () => {
    const slexp = [
        'CSV__TAG__KLUDGE___TABLE_NAME first', 'name,logfile', "DEV,'/log/wrong.log'",
        '', 'CSV__TAG__KLUDGE___TABLE_NAME second', 'name,logfile', "DEV,'/log/${HOSTNAME}_right.log'"
    ].join('\n');
    assert.deepEqual(pick(review('sample.slexp', slexp), 'log-filename-hostname').map(i => i.line), [3]);
    for (const extension of ['.sql', '.msql', '.tbl']) {
        const result = review('sample' + extension, "[select 'job.log' as filename from dual]");
        assert.equal(pick(result, 'log-filename-hostname').length, 1);
    }
});

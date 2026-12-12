const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-not-for-production-123456';
const ingestRouter = require('../routes/ingest');

function findHandler(path, method) {
    const route = ingestRouter.stack.find(layer =>
        layer.route?.path === path && layer.route.methods[method]
    );
    assert.ok(route, `Missing ${method.toUpperCase()} ${path} route`);
    return route.route.stack[route.route.stack.length - 1].handle;
}

function makeResponse() {
    return {
        statusCode: 200,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        },
    };
}

function makeRequest(body, query = {}, investigationExists = true) {
    const calls = [];
    const client = {
        async query(sql, params) {
            calls.push({ sql, params });
            if (/FROM investigations/.test(sql)) {
                return { rows: investigationExists ? [{ id: 55 }] : [] };
            }
            if (/INSERT INTO sources/.test(sql)) return { rows: [{ id: 8 }] };
            if (/INSERT INTO raw_urls/.test(sql)) return { rows: [{ id: 19, status: 'PENDING_SCRAPE' }] };
            if (/INSERT INTO raw_articles/.test(sql)) return { rows: [{ id: 27 }] };
            throw new Error(`Unexpected SQL in test: ${sql}`);
        },
        release() {},
    };
    const req = {
        body,
        query,
        params: {},
        projectContext: { organizationId: 4, projectId: 23 },
        user: { id: 7, email: 'analyst@example.test' },
        app: { locals: { pgPool: { connect: async () => client } } },
    };
    return { req, calls };
}

test('URL intake rejects requests without an investigation id', async () => {
    const handler = findHandler('/url', 'post');
    const { req, calls } = makeRequest({ url: 'https://example.test/report' });
    const res = makeResponse();

    await handler(req, res);

    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /investigation_id/);
    assert.equal(calls.length, 0);
});

test('URL intake rejects a case outside the active project', async () => {
    const handler = findHandler('/url', 'post');
    const { req, calls } = makeRequest(
        { url: 'https://example.test/report', investigation_id: 55 },
        {},
        false
    );
    const res = makeResponse();

    await handler(req, res);

    assert.equal(res.statusCode, 404);
    assert.match(res.body.error, /selected project/);
    assert.equal(calls.length, 1);
});

test('URL intake persists both investigation scope and project ownership', async () => {
    const handler = findHandler('/url', 'post');
    const { req, calls } = makeRequest({
        url: 'https://example.test/report',
        label: 'Quarterly filing',
        investigation_id: 55,
    });
    const res = makeResponse();

    await handler(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.url_id, 19);
    const insertion = calls.find(call => /INSERT INTO raw_urls/.test(call.sql));
    assert.match(insertion.sql, /investigation_id/);
    assert.match(insertion.sql, /raw_urls\.investigation_id = EXCLUDED\.investigation_id/);
    assert.equal(insertion.params[5], 55);
    assert.equal(JSON.parse(insertion.params[2]).investigation_id, 55);
});

test('analyst notes are stored under the selected investigation', async () => {
    const handler = findHandler('/text', 'post');
    const { req, calls } = makeRequest({
        investigation_id: 55,
        title: 'Interview notes',
        text: 'The source described the procurement timeline and identified two documents that need verification.',
    });
    const res = makeResponse();

    await handler(req, res);

    assert.equal(res.statusCode, 200);
    const insertion = calls.find(call => /INSERT INTO raw_urls/.test(call.sql));
    assert.match(insertion.sql, /investigation_id/);
    assert.equal(insertion.params[5], 55);
    assert.match(insertion.params[1], /\/investigation\/55\//);
});

test('document intake accepts multiple files in one investigation request', async () => {
    const handler = findHandler('/document', 'post');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-bulk-'));
    const filePaths = ['first.txt', 'second.txt'].map((name, index) => {
        const filePath = path.join(directory, name);
        fs.writeFileSync(filePath, `This is a sufficiently long test document number ${index + 1}.`);
        return filePath;
    });
    const { req, calls } = makeRequest({ investigation_id: 55 });
    req.files = filePaths.map((filePath, index) => ({
        originalname: path.basename(filePath),
        mimetype: 'text/plain',
        path: filePath,
        size: fs.statSync(filePath).size,
    }));
    const res = makeResponse();

    try {
        await handler(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.results.length, 2);
        assert.equal(res.body.results.every(result => result.status === 'success'), true);
        assert.equal(calls.filter(call => /INSERT INTO raw_articles/.test(call.sql)).length, 2);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('DOC, DOCX, and PPTX uploads use document parsers instead of UTF-8 decoding', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-office-'));
    const extensions = ['doc', 'docx', 'pptx'];
    const filePaths = extensions.map(extension => {
        const filePath = path.join(directory, `sample.${extension}`);
        fs.writeFileSync(filePath, Buffer.from([0, 1, 2, 255]));
        return filePath;
    });
    const officeParser = require('officeparser');
    const WordExtractor = require('word-extractor');
    const originalOfficeParser = officeParser.parseOfficeAsync;
    const originalWordExtract = WordExtractor.prototype.extract;
    const parsedOfficeFiles = [];
    officeParser.parseOfficeAsync = async filePath => {
        parsedOfficeFiles.push(filePath);
        return 'Extracted office document content.';
    };
    WordExtractor.prototype.extract = async () => ({
        getBody: () => 'Extracted legacy Word content.',
        getFootnotes: () => '',
        getEndnotes: () => '',
    });

    try {
        const results = await Promise.all(filePaths.map(filePath =>
            ingestRouter.extractTextFromFile(filePath, 'application/octet-stream')
        ));

        assert.equal(results[0], 'Extracted legacy Word content.');
        assert.deepEqual(results.slice(1), [
            'Extracted office document content.',
            'Extracted office document content.',
        ]);
        assert.deepEqual(parsedOfficeFiles, filePaths.slice(1));
    } finally {
        officeParser.parseOfficeAsync = originalOfficeParser;
        WordExtractor.prototype.extract = originalWordExtract;
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

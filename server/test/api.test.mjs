import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openStore } from '../src/store.mjs';
import { createHandler } from '../src/app.mjs';

let server;
let base;

before(async () => {
    server = createServer(createHandler(openStore(':memory:'), { maxBodyBytes: 1024 }));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const call = async (method, path, { email = 'me@example.com', body } = {}) => {
    const res = await fetch(base + path, {
        method,
        headers: {
            ...(email ? { 'x-forwarded-email': email } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
};

const doc = (name) => ({ name, data: JSON.stringify({ id: 'x', name }) });

test('health needs no login, everything else does', async () => {
    assert.equal((await call('GET', '/api/health', { email: '' })).status, 200);
    assert.equal((await call('GET', '/api/me', { email: '' })).status, 401);
    assert.equal((await call('GET', '/api/diagrams', { email: '' })).status, 401);
});

test('me returns the lower-cased proxy email', async () => {
    const r = await call('GET', '/api/me', { email: 'Me@Example.com' });
    assert.deepEqual(r.body, { email: 'me@example.com' });
});

test('create, update, conflict, delete, resurrect', async () => {
    let r = await call('PUT', '/api/diagrams/d1', { body: { baseVersion: 0, ...doc('one') } });
    assert.deepEqual([r.status, r.body.version], [200, 1]);

    // A second "new" upload of the same id is a conflict, not an overwrite.
    r = await call('PUT', '/api/diagrams/d1', { body: { baseVersion: 0, ...doc('other') } });
    assert.equal(r.status, 409);
    assert.deepEqual(r.body, { error: 'conflict', version: 1, deleted: false, exists: true });

    r = await call('PUT', '/api/diagrams/d1', { body: { baseVersion: 1, ...doc('one v2') } });
    assert.deepEqual([r.status, r.body.version], [200, 2]);

    r = await call('GET', '/api/diagrams/d1');
    assert.equal(r.body.name, 'one v2');
    assert.equal(JSON.parse(r.body.data).name, 'one v2');

    r = await call('DELETE', '/api/diagrams/d1?baseVersion=1');
    assert.equal(r.status, 409);
    r = await call('DELETE', '/api/diagrams/d1?baseVersion=2');
    assert.deepEqual([r.status, r.body.version], [200, 3]);

    r = await call('GET', '/api/diagrams');
    assert.deepEqual(
        r.body.diagrams.map(({ id, version, deleted }) => ({ id, version, deleted })),
        [{ id: 'd1', version: 3, deleted: true }]
    );

    r = await call('PUT', '/api/diagrams/d1', { body: { baseVersion: 3, ...doc('back') } });
    assert.deepEqual([r.status, r.body.version], [200, 4]);
});

test('accounts are separated', async () => {
    await call('PUT', '/api/diagrams/work1', { email: 'work@corp.example', body: { baseVersion: 0, ...doc('w') } });
    const mine = await call('GET', '/api/diagrams');
    assert.ok(!mine.body.diagrams.some((d) => d.id === 'work1'));
    assert.equal((await call('GET', '/api/diagrams/work1')).status, 404);
    // Same id under another account is a different diagram.
    const r = await call('PUT', '/api/diagrams/work1', { body: { baseVersion: 0, ...doc('mine') } });
    assert.equal(r.status, 200);
    const theirs = await call('GET', '/api/diagrams/work1', { email: 'work@corp.example' });
    assert.equal(theirs.body.name, 'w');
});

test('validation', async () => {
    assert.equal((await call('PUT', '/api/diagrams/bad id', { body: { baseVersion: 0, ...doc('x') } })).status, 400);
    assert.equal((await call('PUT', '/api/diagrams/d9', { body: { baseVersion: -1, ...doc('x') } })).status, 400);
    assert.equal((await call('PUT', '/api/diagrams/d9', { body: { baseVersion: 0, name: 'x', data: '{nope' } })).status, 400);
    assert.equal((await call('PUT', '/api/diagrams/d9', { body: { baseVersion: 0, name: 'x', data: 'x'.repeat(2000) } })).status, 413);
    assert.equal((await call('DELETE', '/api/diagrams/d9')).status, 400);
    assert.equal((await call('POST', '/api/diagrams/d9')).status, 405);
    assert.equal((await call('GET', '/api/nope')).status, 404);
});

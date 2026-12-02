// HTTP API for ChartDB server storage (no dependencies, Node >= 22.13).
//
// Authentication is done by oauth2-proxy in front of this service: it sets
// X-Forwarded-Email for every request it lets through. This service must only
// be reachable through that proxy (keep it off the public/Traefik network).
//
//   GET    /api/health                      liveness (no auth)
//   GET    /api/me                          { email }
//   GET    /api/diagrams                    { diagrams: [{id, name, version, deleted, updatedAt}] }
//   GET    /api/diagrams/:id                { id, name, version, deleted, updatedAt, data }
//   PUT    /api/diagrams/:id                body { baseVersion, name, data } -> { version }
//   DELETE /api/diagrams/:id?baseVersion=N  -> { version }
//   A write whose baseVersion is not the current version -> 409 { version, deleted, exists }
import { ConflictError } from './store.mjs';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function createHandler(store, { maxBodyBytes = 20 * 1024 * 1024 } = {}) {
    return async (req, res) => {
        const send = (status, body) => {
            const json = JSON.stringify(body);
            res.writeHead(status, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
                'content-length': Buffer.byteLength(json),
            });
            res.end(json);
        };

        try {
            const url = new URL(req.url, 'http://local');
            const path = url.pathname.replace(/\/+$/, '');

            if (path === '/api/health') {
                return send(200, { ok: true });
            }

            const email = (req.headers['x-forwarded-email'] || '')
                .toString()
                .trim()
                .toLowerCase();
            if (!email) {
                return send(401, { error: 'not signed in' });
            }

            if (path === '/api/me' && req.method === 'GET') {
                return send(200, { email });
            }

            if (path === '/api/diagrams' && req.method === 'GET') {
                return send(200, { diagrams: store.list(email) });
            }

            const m = path.match(/^\/api\/diagrams\/([^/]+)$/);
            if (!m) {
                return send(404, { error: 'not found' });
            }
            const id = decodeURIComponent(m[1]);
            if (!ID_RE.test(id)) {
                return send(400, { error: 'bad diagram id' });
            }

            if (req.method === 'GET') {
                const d = store.get(email, id);
                return d ? send(200, d) : send(404, { error: 'not found' });
            }

            if (req.method === 'PUT') {
                const body = await readJson(req, maxBodyBytes);
                if (
                    !Number.isInteger(body.baseVersion) ||
                    body.baseVersion < 0 ||
                    typeof body.data !== 'string' ||
                    typeof body.name !== 'string'
                ) {
                    return send(400, {
                        error: 'want { baseVersion: int, name: string, data: string }',
                    });
                }
                JSON.parse(body.data); // reject garbage early
                const version = store.put(
                    email,
                    id,
                    body.baseVersion,
                    body.name.slice(0, 500),
                    body.data
                );
                return send(200, { version });
            }

            if (req.method === 'DELETE') {
                const baseVersion = Number(url.searchParams.get('baseVersion'));
                if (!Number.isInteger(baseVersion) || baseVersion < 1) {
                    return send(400, { error: 'want ?baseVersion=N' });
                }
                return send(200, {
                    version: store.remove(email, id, baseVersion),
                });
            }

            return send(405, { error: 'method not allowed' });
        } catch (err) {
            if (err instanceof ConflictError) {
                return send(409, { error: 'conflict', ...err.current });
            }
            if (err instanceof HttpError) {
                return send(err.status, { error: err.message });
            }
            if (err instanceof SyntaxError) {
                return send(400, { error: 'invalid JSON' });
            }
            console.error(err);
            return send(500, { error: 'internal error' });
        }
    };
}

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

async function readJson(req, limit) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) {
            throw new HttpError(413, 'diagram too large');
        }
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

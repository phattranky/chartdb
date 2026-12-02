// Diagram store: one row per (owner, diagram id), whole diagram as JSON.
// Optimistic concurrency: every write names the version it was based on; a
// mismatch is a conflict and nothing is written. Deletes leave a tombstone so
// other devices learn about them.
import { DatabaseSync } from 'node:sqlite';

export class ConflictError extends Error {
    constructor(current) {
        super('version conflict');
        this.current = current;
    }
}

export function openStore(path) {
    const db = new DatabaseSync(path);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS diagrams (
            owner      TEXT    NOT NULL,
            id         TEXT    NOT NULL,
            name       TEXT    NOT NULL DEFAULT '',
            version    INTEGER NOT NULL,
            deleted    INTEGER NOT NULL DEFAULT 0,
            data       TEXT,
            updated_at TEXT    NOT NULL,
            PRIMARY KEY (owner, id)
        ) STRICT;
    `);

    const q = {
        list: db.prepare(
            'SELECT id, name, version, deleted, updated_at FROM diagrams WHERE owner = ? ORDER BY updated_at DESC'
        ),
        get: db.prepare(
            'SELECT id, name, version, deleted, data, updated_at FROM diagrams WHERE owner = ? AND id = ?'
        ),
        head: db.prepare(
            'SELECT version, deleted FROM diagrams WHERE owner = ? AND id = ?'
        ),
        upsert: db.prepare(`
            INSERT INTO diagrams (owner, id, name, version, deleted, data, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (owner, id) DO UPDATE SET
                name = excluded.name, version = excluded.version,
                deleted = excluded.deleted, data = excluded.data,
                updated_at = excluded.updated_at
        `),
    };

    const row = (r) =>
        r && {
            id: r.id,
            name: r.name,
            version: Number(r.version),
            deleted: r.deleted === 1,
            updatedAt: r.updated_at,
            ...(r.data !== undefined ? { data: r.data } : {}),
        };

    // Writes are check-then-write inside one transaction (SQLite serialises them).
    const write = (owner, id, baseVersion, fn) => {
        db.exec('BEGIN IMMEDIATE');
        try {
            const cur = q.head.get(owner, id);
            const curVersion = cur ? Number(cur.version) : 0;
            if (curVersion !== baseVersion) {
                throw new ConflictError({
                    version: curVersion,
                    deleted: cur ? cur.deleted === 1 : false,
                    exists: Boolean(cur),
                });
            }
            const version = curVersion + 1;
            fn(version);
            db.exec('COMMIT');
            return version;
        } catch (err) {
            db.exec('ROLLBACK');
            throw err;
        }
    };

    return {
        list: (owner) => q.list.all(owner).map(row),
        get: (owner, id) => row(q.get.get(owner, id)),
        put: (owner, id, baseVersion, name, data) =>
            write(owner, id, baseVersion, (version) =>
                q.upsert.run(
                    owner,
                    id,
                    name,
                    version,
                    0,
                    data,
                    new Date().toISOString()
                )
            ),
        remove: (owner, id, baseVersion) =>
            write(owner, id, baseVersion, (version) =>
                q.upsert.run(
                    owner,
                    id,
                    '',
                    version,
                    1,
                    null,
                    new Date().toISOString()
                )
            ),
        close: () => db.close(),
    };
}

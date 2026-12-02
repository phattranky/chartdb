// Engine tests against the real server store (server/src/store.mjs), with
// fetch and the Dexie database faked. Each "device" is a fresh module instance
// with its own localStorage contents.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Diagram } from '@/lib/domain/diagram';
import { DatabaseType } from '@/lib/domain/database-type';
// @ts-expect-error plain JS module without types
import { openStore } from '../../../../server/src/store.mjs';

type Store = {
    list: (o: string) => { id: string; version: number; deleted: boolean }[];
    get: (o: string, id: string) => Record<string, unknown> | undefined;
    put: (o: string, id: string, b: number, n: string, d: string) => number;
    remove: (o: string, id: string, b: number) => number;
};

let store: Store;
let user = 'me@example.com';

const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });

// Minimal in-process version of server/src/app.mjs routing.
const fakeFetch = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'http://local');
    const method = init.method ?? 'GET';
    const m = url.pathname.match(/^\/api\/diagrams\/(.+)$/);
    try {
        if (url.pathname === '/api/me') return json(200, { email: user });
        if (url.pathname === '/api/diagrams')
            return json(200, { diagrams: store.list(user) });
        const id = decodeURIComponent(m![1]);
        if (method === 'GET') {
            const d = store.get(user, id);
            return d ? json(200, d) : json(404, {});
        }
        if (method === 'PUT') {
            const b = JSON.parse(String(init.body));
            return json(200, {
                version: store.put(user, id, b.baseVersion, b.name, b.data),
            });
        }
        const base = Number(url.searchParams.get('baseVersion'));
        return json(200, { version: store.remove(user, id, base) });
    } catch (err) {
        const current = (err as { current?: unknown }).current;
        if (current) return json(409, { error: 'conflict', ...current });
        throw err;
    }
};

/** A browser: in-memory "Dexie" with hooks, plus a fresh engine instance. */
const device = async (name: string) => {
    const saved = new Map<string, string>();
    const diagrams = new Map<string, Diagram>();
    const hooks: Record<string, Record<string, (...a: unknown[]) => void>> = {};
    const tableNames = [
        'diagrams',
        'db_tables',
        'db_relationships',
        'db_dependencies',
        'areas',
        'db_custom_types',
        'notes',
        'config',
        'diagram_filters',
    ];
    const db = {
        tables: tableNames.map((n) => ({ name: n })),
        table: (n: string) => ({
            hook: (ev: string, fn: (...a: unknown[]) => void) => {
                (hooks[n] ??= {})[ev] = fn;
            },
        }),
    };
    const storage = {
        getDiagram: async (id: string) =>
            diagrams.has(id) ? structuredClone(diagrams.get(id)!) : undefined,
        addDiagram: async ({ diagram }: { diagram: Diagram }) => {
            if (diagrams.has(diagram.id)) throw new Error('ConstraintError');
            diagrams.set(diagram.id, structuredClone(diagram));
            hooks.diagrams?.creating?.(diagram.id, diagram);
        },
        deleteDiagram: async (id: string) => {
            if (diagrams.delete(id)) hooks.diagrams?.deleting?.(id, {});
        },
        listDiagrams: async () => [...diagrams.values()],
    };

    // Switch localStorage to this device, load a fresh engine.
    const swapIn = () => {
        localStorage.clear();
        saved.forEach((v, k) => localStorage.setItem(k, v));
    };
    const swapOut = () => {
        saved.clear();
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i)!;
            saved.set(k, localStorage.getItem(k)!);
        }
    };
    swapIn();
    vi.resetModules();
    const engine = await import('../engine');
    await engine.bootstrapServerSync();
    engine.attachDatabase(db as never);
    await engine.startSync(storage as never);
    swapOut();

    const run = async <T>(fn: () => Promise<T>): Promise<T> => {
        swapIn();
        try {
            return await fn();
        } finally {
            swapOut();
        }
    };

    return {
        name,
        engine,
        diagrams,
        /** User edits a diagram in the editor (Dexie write + hook). */
        edit: (id: string, patch: Partial<Diagram>) => {
            diagrams.set(id, { ...diagrams.get(id)!, ...patch });
            hooks.diagrams.updating(patch, id, diagrams.get(id));
        },
        create: (d: Diagram) => {
            diagrams.set(d.id, d);
            hooks.diagrams.creating(d.id, d);
        },
        remove: (id: string) => {
            diagrams.delete(id);
            hooks.diagrams.deleting(id, {});
        },
        sync: () => run(() => engine.syncNow()),
    };
};

const diagram = (id: string, name: string): Diagram => ({
    id,
    name,
    databaseType: DatabaseType.POSTGRESQL,
    tables: [],
    relationships: [],
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-02T00:00:00Z'),
});

beforeEach(() => {
    store = openStore(':memory:');
    user = 'me@example.com';
    window.env = { SERVER_STORAGE: 'true' };
    vi.stubGlobal('fetch', vi.fn(fakeFetch));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.defineProperty(window, 'location', {
        value: { ...window.location, pathname: '/', reload: vi.fn() },
        writable: true,
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
});

describe('server sync engine', () => {
    it('uses one browser database per account', async () => {
        const a = await device('a');
        expect(a.engine.localDatabaseName()).toBe('ChartDB:me@example.com');
    });

    it('uploads new diagrams and brings them to another device', async () => {
        const laptop = await device('laptop');
        laptop.create(diagram('d1', 'Orders'));
        await laptop.sync();
        expect(store.get(user, 'd1')?.version).toBe(1);

        const phone = await device('phone');
        const got = phone.diagrams.get('d1')!;
        expect(got.name).toBe('Orders');
        expect(got.createdAt).toBeInstanceOf(Date);

        phone.edit('d1', { name: 'Orders v2' });
        await phone.sync();
        expect(store.get(user, 'd1')?.name).toBe('Orders v2');

        await laptop.sync();
        expect(laptop.diagrams.get('d1')!.name).toBe('Orders v2');
    });

    it('keeps both copies on a conflict', async () => {
        const laptop = await device('laptop');
        laptop.create(diagram('d1', 'Orders'));
        await laptop.sync();
        const phone = await device('phone');

        phone.edit('d1', { name: 'Phone edit' });
        await phone.sync();
        laptop.edit('d1', { name: 'Laptop edit' });
        await laptop.sync();

        const names = [...laptop.diagrams.values()].map((d) => d.name).sort();
        expect(names[0]).toMatch(/^Laptop edit \(conflict copy /);
        expect(names[1]).toBe('Phone edit');
        await laptop.sync(); // the copy uploads as its own diagram
        const server = store
            .list(user)
            .filter((d) => !d.deleted)
            .map((d) => String(store.get(user, d.id)?.name))
            .sort();
        expect(server).toEqual(names);
    });

    it('propagates deletes and lets a later edit win over a delete', async () => {
        const laptop = await device('laptop');
        laptop.create(diagram('d1', 'Orders'));
        laptop.create(diagram('d2', 'Users'));
        await laptop.sync();
        const phone = await device('phone');

        laptop.remove('d1');
        laptop.remove('d2');
        await laptop.sync();
        expect(store.get(user, 'd1')?.deleted).toBe(true);

        phone.edit('d2', { name: 'Users (edited offline)' });
        await phone.sync();
        expect(phone.diagrams.has('d1')).toBe(false);
        expect(phone.diagrams.get('d2')!.name).toBe('Users (edited offline)');
        expect(store.get(user, 'd2')?.deleted).toBe(false);
    });

    it('keeps accounts apart', async () => {
        const personal = await device('personal');
        personal.create(diagram('d1', 'Home lab'));
        await personal.sync();

        user = 'work@corp.example';
        const work = await device('work');
        expect(work.engine.localDatabaseName()).toBe(
            'ChartDB:work@corp.example'
        );
        expect(work.diagrams.size).toBe(0);
    });

    it('turns sync off when ChartDB adds a table it does not know', async () => {
        vi.resetModules();
        const engine = await import('../engine');
        await engine.bootstrapServerSync();
        engine.attachDatabase({
            tables: [{ name: 'diagrams' }, { name: 'new_feature_rows' }],
            table: () => ({ hook: () => {} }),
        } as never);
        expect(engine.getState().status).toBe('error');
        expect(engine.getState().error).toContain('new_feature_rows');
    });

    it('keeps local changes when offline', async () => {
        const laptop = await device('laptop');
        laptop.create(diagram('d1', 'Orders'));
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => {
                throw new TypeError('Failed to fetch');
            })
        );
        await laptop.sync();
        expect(laptop.engine.getState().status).toBe('offline');
        expect(laptop.engine.getState().pending).toBe(1);

        vi.stubGlobal('fetch', vi.fn(fakeFetch));
        await laptop.sync();
        expect(laptop.engine.getState()).toMatchObject({
            status: 'synced',
            pending: 0,
        });
        expect(store.get(user, 'd1')?.version).toBe(1);
    });
});

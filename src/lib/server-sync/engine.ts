// Server storage for the ChartDB fork.
//
// The browser database (Dexie/IndexedDB) stays the working copy, so the editor
// is as fast as upstream. This engine watches it with Dexie hooks, and pushes
// each changed diagram to the server as one JSON document (debounced). Pulls
// bring other devices' changes in. Every write carries the server version it
// was based on; on a conflict nothing is lost: the server copy is kept and the
// local one is saved as a "(conflict copy …)" diagram.
//
// Wiring (kept small on purpose, see FORK.md):
//   main.tsx          bootstrapServerSync() before rendering
//   storage-provider  localDatabaseName(), attachDatabase(db), useServerSyncGate()
//   top-navbar        <AccountMenu />
import type Dexie from 'dexie';
import type { Table } from 'dexie';
import type { Diagram } from '@/lib/domain/diagram';
import { cloneDiagram } from '@/lib/clone';
import { generateDiagramId } from '@/lib/utils';
import { ApiError, OfflineError, api, type ConflictBody } from './api';
import { planSync, type SyncMeta } from './plan';

export const SERVER_STORAGE: boolean =
    (window?.env?.SERVER_STORAGE ?? import.meta.env.VITE_SERVER_STORAGE) ===
    'true';

/** Dexie tables holding per-diagram rows, and the Diagram field each maps to. */
export const SYNCED_TABLES = {
    db_tables: 'tables',
    db_relationships: 'relationships',
    db_dependencies: 'dependencies',
    areas: 'areas',
    db_custom_types: 'customTypes',
    notes: 'notes',
} as const;
/** Tables that are per-browser view state and deliberately not synced. */
const LOCAL_ONLY_TABLES = ['config', 'diagram_filters'];

const FULL = {
    includeTables: true,
    includeRelationships: true,
    includeDependencies: true,
    includeAreas: true,
    includeCustomTypes: true,
    includeNotes: true,
} as const;

export interface BoundStorage {
    getDiagram: (
        id: string,
        options?: typeof FULL
    ) => Promise<Diagram | undefined>;
    addDiagram: (params: { diagram: Diagram }) => Promise<void>;
    deleteDiagram: (id: string) => Promise<void>;
    listDiagrams: () => Promise<Diagram[]>;
}

export type SyncStatus =
    | 'disabled'
    | 'starting'
    | 'synced'
    | 'syncing'
    | 'offline'
    | 'signed-out'
    | 'error';

export interface SyncState {
    status: SyncStatus;
    email?: string;
    pending: number;
    lastSyncedAt?: Date;
    error?: string;
}

const NOTICE_KEY = 'chartdb-sync:notices';
const LAST_USER_KEY = 'chartdb-sync:last-user';
const PUSH_DEBOUNCE_MS = 1500;
const PUSH_MAX_WAIT_MS = 10_000;
const RETRY_MS = 30_000;
const PULL_INTERVAL_MS = 5 * 60_000;
const PULL_ON_FOCUS_AFTER_MS = 20_000;

// ---------------------------------------------------------------- state ----

let state: SyncState = {
    status: SERVER_STORAGE ? 'starting' : 'disabled',
    pending: 0,
};
const listeners = new Set<() => void>();
const noticeListeners = new Set<(msg: string) => void>();

const setState = (patch: Partial<SyncState>) => {
    state = { ...state, ...patch };
    listeners.forEach((l) => l());
};

export const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
};
export const getState = () => state;

/** Messages for the user (conflicts etc.); survive a reload. */
export const onNotice = (l: (msg: string) => void) => {
    noticeListeners.add(l);
    const queued = readJson<string[]>(sessionStorage, NOTICE_KEY, []);
    sessionStorage.removeItem(NOTICE_KEY);
    queued.forEach((m) => l(m));
    return () => noticeListeners.delete(l);
};

const notify = (msg: string, { afterReload = false } = {}) => {
    if (afterReload || noticeListeners.size === 0) {
        const queued = readJson<string[]>(sessionStorage, NOTICE_KEY, []);
        sessionStorage.setItem(NOTICE_KEY, JSON.stringify([...queued, msg]));
        return;
    }
    noticeListeners.forEach((l) => l(msg));
};

function readJson<T>(store: Storage, key: string, fallback: T): T {
    try {
        const raw = store.getItem(key);
        return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
        return fallback;
    }
}

// ---------------------------------------------------------------- user -----

let email: string | undefined;

/**
 * Call once before rendering. Resolves the signed-in account (via oauth2-proxy)
 * so each account gets its own browser database. Offline: reuse the last one.
 */
export const bootstrapServerSync = async (): Promise<void> => {
    if (!SERVER_STORAGE) return;
    try {
        email = (await api.me()).email;
        localStorage.setItem(LAST_USER_KEY, email);
        setState({ email });
    } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
            setState({ status: 'signed-out', error: 'Not signed in' });
            return;
        }
        email = localStorage.getItem(LAST_USER_KEY) ?? undefined;
        setState({
            email,
            status: email ? 'offline' : 'error',
            error: email ? undefined : `Cannot reach the server: ${err}`,
        });
    }
};

/** Browser database name: one per account when server storage is on. */
export const localDatabaseName = (): string =>
    SERVER_STORAGE && email ? `ChartDB:${email}` : 'ChartDB';

export const signInUrl = () =>
    `/oauth2/start?rd=${encodeURIComponent(location.pathname + location.search)}`;
export const switchAccountUrl = () =>
    `/oauth2/sign_out?rd=${encodeURIComponent('/')}`;

// ---------------------------------------------------------------- meta -----

const metaKey = () => `chartdb-sync:meta:${email}`;
let meta: SyncMeta = { items: {}, dirty: {} };
const loadMeta = () => {
    meta = readJson<SyncMeta>(localStorage, metaKey(), {
        items: {},
        dirty: {},
    });
    meta.items ??= {};
    meta.dirty ??= {};
};
const saveMeta = () => {
    localStorage.setItem(metaKey(), JSON.stringify(meta));
    setState({ pending: Object.keys(meta.dirty).length });
};

// ---------------------------------------------------------------- hooks ----

let storage: BoundStorage | undefined;
let disabled = false; // permanent: unknown tables, sync must not run
let suppress = 0; // >0 while the engine itself writes (pulls), so hooks ignore it
const edits = new Map<string, number>(); // id -> edit counter, to spot edits during a push
let pushTimer: ReturnType<typeof setTimeout> | undefined;
let firstDirtyAt = 0;

const mark = (id: unknown) => {
    if (suppress > 0 || typeof id !== 'string' || !id) return;
    edits.set(id, (edits.get(id) ?? 0) + 1);
    if (!meta.dirty[id]) {
        meta.dirty[id] = true;
        saveMeta();
    }
    schedulePush();
};

const schedulePush = (delay = PUSH_DEBOUNCE_MS) => {
    const now = Date.now();
    if (!pushTimer) firstDirtyAt = now;
    clearTimeout(pushTimer);
    const wait = Math.min(delay, PUSH_MAX_WAIT_MS - (now - firstDirtyAt));
    pushTimer = setTimeout(
        () => {
            pushTimer = undefined;
            void flush();
        },
        Math.max(0, wait)
    );
};

/**
 * Register change hooks on a freshly built ChartDB Dexie instance. If upstream
 * added a table this engine does not know, sync is switched off (loudly)
 * rather than silently not syncing that data.
 */
export const attachDatabase = (db: Dexie) => {
    if (!SERVER_STORAGE || !email) return;
    const known = new Set([
        'diagrams',
        ...Object.keys(SYNCED_TABLES),
        ...LOCAL_ONLY_TABLES,
    ]);
    const unknown = db.tables.map((t) => t.name).filter((n) => !known.has(n));
    if (unknown.length) {
        disabled = true;
        setState({
            status: 'error',
            error: `Sync is off: this ChartDB version has tables the sync does not know (${unknown.join(', ')}). Update SYNCED_TABLES in src/lib/server-sync/engine.ts.`,
        });
        return;
    }

    const diagrams = db.table('diagrams') as Table<Diagram, string>;
    diagrams.hook('creating', (pk, obj) => mark(obj?.id ?? pk));
    diagrams.hook('updating', (mods, pk) => {
        mark(pk);
        const m = mods as Partial<Diagram>;
        if (m.id) mark(m.id);
    });
    diagrams.hook('deleting', (pk) => mark(pk));

    for (const name of Object.keys(SYNCED_TABLES)) {
        const t = db.table(name) as Table<{ diagramId: string }, string>;
        t.hook('creating', (_pk, obj) => mark(obj?.diagramId));
        t.hook('updating', (mods, _pk, obj) => {
            mark(obj?.diagramId);
            const m = mods as { diagramId?: string };
            if (m.diagramId) mark(m.diagramId);
        });
        t.hook('deleting', (_pk, obj) => mark(obj?.diagramId));
    }
};

// ---------------------------------------------------------------- push -----

let flushing: Promise<void> | undefined;

const flush = (): Promise<void> => {
    if (!flushing) {
        flushing = doFlush().finally(() => {
            flushing = undefined;
        });
    }
    return flushing;
};

const stopOn = (err: unknown): boolean => {
    if (err instanceof OfflineError) {
        setState({ status: 'offline' });
        schedulePush(RETRY_MS);
        return true;
    }
    if (err instanceof ApiError && err.status === 401) {
        setState({ status: 'signed-out', error: 'Session expired' });
        return true;
    }
    return false;
};

const doFlush = async () => {
    if (!storage || !email || disabled) return;
    if (state.status === 'signed-out') return;
    const ids = Object.keys(meta.dirty);
    if (!ids.length) return;
    setState({ status: 'syncing' });
    for (const id of ids) {
        try {
            await pushOne(id);
        } catch (err) {
            if (stopOn(err)) return;
            console.error('[server-sync] push failed', id, err);
            setState({
                status: 'error',
                error: `Saving to the server failed: ${err}`,
            });
            schedulePush(RETRY_MS);
            return;
        }
    }
    setState({ status: 'synced', lastSyncedAt: new Date(), error: undefined });
    if (Object.keys(meta.dirty).length) schedulePush();
};

const pushOne = async (id: string) => {
    const before = edits.get(id) ?? 0;
    const base = meta.items[id]?.v ?? 0;
    const local = await storage!.getDiagram(id, FULL);
    const done = (v: number, deleted = false) => {
        meta.items[id] = deleted ? { v, deleted: true } : { v };
        if ((edits.get(id) ?? 0) === before) delete meta.dirty[id];
        saveMeta();
    };

    if (!local) {
        if (base === 0 || meta.items[id]?.deleted) {
            delete meta.dirty[id]; // never on the server, or already deleted there
            saveMeta();
            return;
        }
        try {
            done((await api.remove(id, base)).version, true);
        } catch (err) {
            if (!(err instanceof ApiError && err.status === 409)) throw err;
            await restoreAfterDeleteConflict(id);
        }
        return;
    }

    try {
        done(
            (await api.put(id, base, local.name, JSON.stringify(local))).version
        );
    } catch (err) {
        if (!(err instanceof ApiError && err.status === 409)) throw err;
        const c = err.body as unknown as ConflictBody;
        if (c.deleted) {
            // Deleted on another device, edited here afterwards: keep it.
            done(
                (
                    await api.put(
                        id,
                        c.version,
                        local.name,
                        JSON.stringify(local)
                    )
                ).version
            );
        } else {
            await keepBoth(id, local);
        }
    }
};

/** Server copy wins the id; the local copy is saved as a new diagram. */
const keepBoth = async (id: string, local: Diagram) => {
    const server = await api.get(id);
    const stamp = new Date().toLocaleString();
    const copy: Diagram = {
        ...cloneDiagram(local).diagram,
        id: generateDiagramId(),
        name: `${local.name} (conflict copy ${stamp})`,
    };
    await storage!.addDiagram({ diagram: copy }); // hooks mark it -> uploaded as new
    await replaceLocal(id, server.version, server.data);
    const msg = `"${local.name}" was changed on another device. The server version is kept; your version was saved as "${copy.name}".`;
    if (!reloadIfOpen([id], msg)) notify(msg);
};

const restoreAfterDeleteConflict = async (id: string) => {
    const server = await api.get(id);
    if (server.deleted) {
        meta.items[id] = { v: server.version, deleted: true };
        delete meta.dirty[id];
        saveMeta();
        return;
    }
    await replaceLocal(id, server.version, server.data);
    notify(
        `"${server.name}" was deleted here but changed on another device, so it was restored.`
    );
};

// ---------------------------------------------------------------- pull -----

const revive = (id: string, data: string | null): Diagram => {
    const d = JSON.parse(data ?? 'null');
    if (!d || d.id !== id || typeof d.name !== 'string') {
        throw new Error(`server copy of ${id} is not a diagram`);
    }
    d.createdAt = new Date(d.createdAt);
    d.updatedAt = new Date(d.updatedAt);
    return d as Diagram;
};

const replaceLocal = async (
    id: string,
    version: number,
    data: string | null
) => {
    const diagram = revive(id, data);
    suppress++;
    try {
        await storage!.deleteDiagram(id);
        await storage!.addDiagram({ diagram });
    } finally {
        suppress--;
    }
    meta.items[id] = { v: version };
    delete meta.dirty[id];
    saveMeta();
};

const openDiagramId = () =>
    location.pathname.match(/^\/diagrams\/([^/]+)/)?.[1];

/** The editor keeps the open diagram in memory: reload it if we replaced it. */
const reloadIfOpen = (ids: string[], msg?: string): boolean => {
    if (!initialDone) return false; // editor has not loaded anything yet
    const open = openDiagramId();
    if (!open || !ids.includes(open)) return false;
    if (msg) notify(msg, { afterReload: true });
    location.reload();
    return true;
};

let lastPullAt = 0;
let pulling: Promise<void> | undefined;

export const pull = (): Promise<void> => {
    if (!pulling) {
        pulling = doPull().finally(() => {
            pulling = undefined;
        });
    }
    return pulling;
};

const doPull = async () => {
    if (!storage || !email || disabled) return;
    if (state.status === 'signed-out') return;
    await flushing;
    setState({ status: 'syncing' });
    try {
        const server = await api.list();
        const localIds = new Set(
            (await storage.listDiagrams()).map((d) => d.id)
        );
        const changedHere: string[] = [];
        for (const a of planSync({ server, localIds, meta })) {
            switch (a.kind) {
                case 'download': {
                    const s = await api.get(a.id);
                    if (s.deleted) break; // raced with a delete; next pull handles it
                    await replaceLocal(a.id, s.version, s.data);
                    changedHere.push(a.id);
                    break;
                }
                case 'delete-local':
                    suppress++;
                    try {
                        await storage.deleteDiagram(a.id);
                    } finally {
                        suppress--;
                    }
                    meta.items[a.id] = { v: a.version, deleted: true };
                    delete meta.dirty[a.id];
                    changedHere.push(a.id);
                    break;
                case 'push':
                    if (a.base !== undefined) {
                        meta.items[a.id] = { v: a.base };
                    }
                    meta.dirty[a.id] = true;
                    break;
                case 'record-tombstone':
                    meta.items[a.id] = { v: a.version, deleted: true };
                    delete meta.dirty[a.id];
                    break;
                case 'forget':
                    delete meta.items[a.id];
                    delete meta.dirty[a.id];
                    break;
            }
        }
        saveMeta();
        lastPullAt = Date.now();
        setState({
            status: 'synced',
            lastSyncedAt: new Date(),
            error: undefined,
        });
        if (reloadIfOpen(changedHere)) return;
        if (Object.keys(meta.dirty).length) await flush();
    } catch (err) {
        if (stopOn(err)) return;
        console.error('[server-sync] pull failed', err);
        setState({
            status: 'error',
            error: `Loading from the server failed: ${err}`,
        });
    }
};

export const syncNow = async () => {
    if (disabled || state.status === 'signed-out') return;
    clearTimeout(pushTimer);
    pushTimer = undefined;
    await flush();
    await pull();
};

// ---------------------------------------------------------------- start ----

let initialDone = false;
let initial: Promise<void> | undefined;

/**
 * Bind the StorageProvider's functions and run the first pull (once per page
 * load). Resolves when the browser database matches the server, or after a
 * timeout / when offline, so the app never hangs on the network.
 */
export const startSync = (bound: BoundStorage): Promise<void> => {
    storage = bound;
    if (!SERVER_STORAGE || !email) return Promise.resolve();
    if (!initial) {
        loadMeta();
        setState({ pending: Object.keys(meta.dirty).length });
        const first = pull();
        initial = Promise.race([
            first,
            new Promise<void>((r) => setTimeout(r, 10_000)),
        ])
            .then(offerLegacyImport)
            .then(() => {
                initialDone = true;
            });

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                void flush();
            } else if (Date.now() - lastPullAt > PULL_ON_FOCUS_AFTER_MS) {
                void pull();
            }
        });
        window.addEventListener('online', () => void syncNow());
        window.addEventListener('pagehide', () => void flush());
        setInterval(() => {
            if (document.visibilityState === 'visible') void pull();
        }, PULL_INTERVAL_MS);
    }
    return initial;
};

export const isStarted = () => !SERVER_STORAGE || !email || initialDone;

// ------------------------------------------------- legacy local diagrams ---

/** Diagrams saved in this browser before sign-in, not yet in this account. */
export const countLegacyDiagrams = async (): Promise<number> => {
    const { default: DexieCtor } = await import('dexie');
    if (!(await DexieCtor.exists('ChartDB'))) return 0;
    const legacy = new DexieCtor('ChartDB');
    try {
        await legacy.open();
        const ids = (await legacy
            .table('diagrams')
            .toCollection()
            .primaryKeys()) as string[];
        const have = new Set(
            ((await storage?.listDiagrams()) ?? []).map((d) => d.id)
        );
        return ids.filter((id) => !have.has(id)).length;
    } finally {
        legacy.close();
    }
};

/**
 * First sign-in of an account in a browser that has diagrams from before
 * sign-in: ask once (before the editor opens) whether to copy them in. The
 * account menu offers the same later.
 */
const offerLegacyImport = async () => {
    const key = `chartdb-sync:legacy-offered:${email}`;
    try {
        if (localStorage.getItem(key)) return;
        const n = await countLegacyDiagrams();
        if (!n) return;
        localStorage.setItem(key, new Date().toISOString());
        const yes = window.confirm(
            `This browser has ${n} diagram(s) saved before sign-in.\n\n` +
                `Copy them into ${email}?\n\n` +
                `(You can also do this later from the account menu, top right.)`
        );
        if (yes) {
            const imported = await importLegacyDiagrams();
            notify(`${imported} diagram(s) copied into ${email}.`);
        }
    } catch (err) {
        console.error('[server-sync] legacy import offer failed', err);
    }
};

/** Copy those diagrams into the signed-in account (originals are kept). */
export const importLegacyDiagrams = async (): Promise<number> => {
    if (!storage) return 0;
    const { default: DexieCtor } = await import('dexie');
    const legacy = new DexieCtor('ChartDB');
    await legacy.open();
    try {
        const existing = new Set(
            (await storage.listDiagrams()).map((d) => d.id)
        );
        let imported = 0;
        for (const d of await legacy.table('diagrams').toArray()) {
            if (existing.has(d.id)) continue;
            const diagram: Record<string, unknown> = { ...d };
            for (const [table, field] of Object.entries(SYNCED_TABLES)) {
                if (!legacy.tables.some((t) => t.name === table)) continue;
                const rows = await legacy
                    .table(table)
                    .where('diagramId')
                    .equals(d.id)
                    .toArray();
                diagram[field] = rows.map((row) => {
                    const copy = { ...row };
                    delete copy.diagramId;
                    return copy;
                });
            }
            await storage.addDiagram({
                diagram: diagram as unknown as Diagram,
            });
            imported++;
        }
        return imported;
    } finally {
        legacy.close();
    }
};

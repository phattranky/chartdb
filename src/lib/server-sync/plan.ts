// Pure decision logic for one pull: compare the server list with what this
// browser has and what it last synced. Kept free of I/O so it can be tested.

export interface ServerItem {
    id: string;
    name: string;
    version: number;
    deleted: boolean;
}

/** What this browser last agreed with the server, per diagram. */
export interface MetaItem {
    v: number; // server version last synced
    deleted?: boolean; // that version was a tombstone
}

export interface SyncMeta {
    items: Record<string, MetaItem>;
    dirty: Record<string, true>; // local changes not yet on the server
}

export type PlanAction =
    | { kind: 'download'; id: string; version: number } // add or replace local copy
    | { kind: 'delete-local'; id: string; version: number } // deleted on another device
    | { kind: 'push'; id: string; base?: number } // mark dirty (optionally re-base) and push
    | { kind: 'record-tombstone'; id: string; version: number }
    | { kind: 'forget'; id: string };

export const planSync = ({
    server,
    localIds,
    meta,
}: {
    server: ServerItem[];
    localIds: Set<string>;
    meta: SyncMeta;
}): PlanAction[] => {
    const actions: PlanAction[] = [];
    const byId = new Map(server.map((s) => [s.id, s]));
    const ids = new Set<string>([
        ...byId.keys(),
        ...localIds,
        ...Object.keys(meta.items),
        ...Object.keys(meta.dirty),
    ]);

    for (const id of ids) {
        const s = byId.get(id);
        const m = meta.items[id];
        const local = localIds.has(id);
        const dirty = Boolean(meta.dirty[id]);

        if (s && !s.deleted) {
            if (!local) {
                // Synced at this exact version and gone here: deleted on this
                // device, the delete is not on the server yet.
                if (m && !m.deleted && m.v === s.version) {
                    actions.push({ kind: 'push', id });
                } else {
                    actions.push({ kind: 'download', id, version: s.version });
                }
            } else if (!m || m.deleted) {
                // Local copy the server also has but never synced from here:
                // push with the old base -> conflict -> both copies kept.
                actions.push({ kind: 'push', id, base: m?.v ?? 0 });
            } else if (m.v === s.version) {
                if (dirty) actions.push({ kind: 'push', id });
            } else if (m.v < s.version) {
                // Newer on the server. With local edits the push conflicts and
                // keeps both; without, take the server copy.
                actions.push(
                    dirty
                        ? { kind: 'push', id }
                        : { kind: 'download', id, version: s.version }
                );
            } else {
                // m.v > s.version: the server went back in time (restored
                // from backup). This browser has newer data: re-upload it.
                actions.push({ kind: 'push', id, base: s.version });
            }
        } else if (s && s.deleted) {
            if (local && dirty) {
                actions.push({ kind: 'push', id }); // resurrect: edited here after the delete
            } else if (local) {
                actions.push({ kind: 'delete-local', id, version: s.version });
            } else if (!m || m.v !== s.version || !m.deleted || dirty) {
                actions.push({
                    kind: 'record-tombstone',
                    id,
                    version: s.version,
                });
            }
        } else {
            // Not on the server at all.
            if (local) {
                actions.push({ kind: 'push', id, base: 0 });
            } else if (m || dirty) {
                actions.push({ kind: 'forget', id });
            }
        }
    }

    return actions;
};

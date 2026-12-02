import { describe, expect, it } from 'vitest';
import { planSync, type SyncMeta } from '../plan';

const s = (id: string, version: number, deleted = false) => ({
    id,
    name: id,
    version,
    deleted,
});
const meta = (
    items: SyncMeta['items'] = {},
    dirty: string[] = []
): SyncMeta => ({
    items,
    dirty: Object.fromEntries(dirty.map((d) => [d, true as const])),
});
const plan = (
    server: ReturnType<typeof s>[],
    local: string[],
    m: SyncMeta = meta()
) => planSync({ server, localIds: new Set(local), meta: m });

describe('planSync', () => {
    it('downloads diagrams this browser does not have', () => {
        expect(plan([s('a', 3)], [])).toEqual([
            { kind: 'download', id: 'a', version: 3 },
        ]);
    });

    it('uploads diagrams the server does not have', () => {
        expect(plan([], ['a'])).toEqual([{ kind: 'push', id: 'a', base: 0 }]);
    });

    it('does nothing when in step', () => {
        expect(plan([s('a', 2)], ['a'], meta({ a: { v: 2 } }))).toEqual([]);
    });

    it('pushes local edits on top of the same version', () => {
        expect(plan([s('a', 2)], ['a'], meta({ a: { v: 2 } }, ['a']))).toEqual([
            { kind: 'push', id: 'a' },
        ]);
    });

    it('takes newer server copies when there are no local edits', () => {
        expect(plan([s('a', 5)], ['a'], meta({ a: { v: 2 } }))).toEqual([
            { kind: 'download', id: 'a', version: 5 },
        ]);
    });

    it('pushes (and so conflicts, keeping both) when both sides changed', () => {
        expect(plan([s('a', 5)], ['a'], meta({ a: { v: 2 } }, ['a']))).toEqual([
            { kind: 'push', id: 'a' },
        ]);
    });

    it('a local copy never synced from here conflicts instead of overwriting', () => {
        expect(plan([s('a', 1)], ['a'])).toEqual([
            { kind: 'push', id: 'a', base: 0 },
        ]);
    });

    it('sends a pending local delete', () => {
        expect(plan([s('a', 2)], [], meta({ a: { v: 2 } }, ['a']))).toEqual([
            { kind: 'push', id: 'a' },
        ]);
    });

    it('re-downloads when deleted here but changed elsewhere', () => {
        expect(plan([s('a', 4)], [], meta({ a: { v: 2 } }, ['a']))).toEqual([
            { kind: 'download', id: 'a', version: 4 },
        ]);
    });

    it('deletes locally what was deleted on another device', () => {
        expect(plan([s('a', 3, true)], ['a'], meta({ a: { v: 2 } }))).toEqual([
            { kind: 'delete-local', id: 'a', version: 3 },
        ]);
    });

    it('keeps a diagram edited here after it was deleted elsewhere', () => {
        expect(
            plan([s('a', 3, true)], ['a'], meta({ a: { v: 2 } }, ['a']))
        ).toEqual([{ kind: 'push', id: 'a' }]);
    });

    it('records tombstones once', () => {
        expect(plan([s('a', 3, true)], [])).toEqual([
            { kind: 'record-tombstone', id: 'a', version: 3 },
        ]);
        expect(
            plan([s('a', 3, true)], [], meta({ a: { v: 3, deleted: true } }))
        ).toEqual([]);
    });

    it('re-uploads when the server went back in time (restored backup)', () => {
        expect(plan([s('a', 2)], ['a'], meta({ a: { v: 7 } }))).toEqual([
            { kind: 'push', id: 'a', base: 2 },
        ]);
        expect(plan([], ['a'], meta({ a: { v: 7 } }))).toEqual([
            { kind: 'push', id: 'a', base: 0 },
        ]);
    });

    it('forgets metadata for diagrams gone everywhere', () => {
        expect(plan([], [], meta({ a: { v: 1 } }))).toEqual([
            { kind: 'forget', id: 'a' },
        ]);
    });
});

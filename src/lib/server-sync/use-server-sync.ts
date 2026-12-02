import { useEffect, useState, useSyncExternalStore } from 'react';
import {
    getState,
    isStarted,
    startSync,
    subscribe,
    type BoundStorage,
    type SyncState,
} from './engine';

/** Live sync status for the UI. */
export const useServerSyncState = (): SyncState =>
    useSyncExternalStore(subscribe, getState);

/**
 * Used by StorageProvider: binds its functions to the sync engine and holds
 * rendering until the first pull is done (so the editor loads the newest copy).
 */
export const useServerSyncGate = (bound: BoundStorage): boolean => {
    const [ready, setReady] = useState(isStarted);
    const { getDiagram, addDiagram, deleteDiagram, listDiagrams } = bound;

    useEffect(() => {
        let alive = true;
        startSync({ getDiagram, addDiagram, deleteDiagram, listDiagrams }).then(
            () => alive && setReady(true)
        );
        return () => {
            alive = false;
        };
    }, [getDiagram, addDiagram, deleteDiagram, listDiagrams]);

    return ready;
};

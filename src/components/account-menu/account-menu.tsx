import React, { useCallback, useEffect, useState } from 'react';
import {
    Cloud,
    CloudOff,
    LoaderCircle,
    TriangleAlert,
    UserRound,
} from 'lucide-react';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/dropdown-menu/dropdown-menu';
import { toast } from '@/components/toast/use-toast';
import {
    SERVER_STORAGE,
    countLegacyDiagrams,
    importLegacyDiagrams,
    onNotice,
    signInUrl,
    switchAccountUrl,
    syncNow,
} from '@/lib/server-sync/engine';
import { useServerSyncState } from '@/lib/server-sync/use-server-sync';

const LABELS = {
    disabled: 'Local only',
    starting: 'Connecting…',
    synced: 'Saved to server',
    syncing: 'Saving…',
    offline: 'Offline: changes kept in this browser',
    'signed-out': 'Signed out: changes kept in this browser',
    error: 'Sync problem',
} as const;

/** Signed-in account, server sync status, account switch (fork addition). */
export const AccountMenu: React.FC = () => {
    const sync = useServerSyncState();
    const [legacy, setLegacy] = useState(0);

    useEffect(() => {
        const off = onNotice((msg) =>
            toast({ title: 'Server sync', description: msg })
        );
        return () => {
            off();
        };
    }, []);

    const refreshLegacy = useCallback(() => {
        countLegacyDiagrams()
            .then(setLegacy)
            .catch(() => setLegacy(0));
    }, []);
    useEffect(refreshLegacy, [refreshLegacy]);

    const importLegacy = useCallback(async () => {
        try {
            const n = await importLegacyDiagrams();
            toast({
                title: 'Imported',
                description: `${n} diagram(s) copied into ${sync.email}. Open them from File → Open.`,
            });
        } catch (err) {
            toast({
                variant: 'destructive',
                title: 'Import failed',
                description: String(err),
            });
        }
        refreshLegacy();
    }, [refreshLegacy, sync.email]);

    if (!SERVER_STORAGE) return null;

    const Icon =
        sync.status === 'syncing' || sync.status === 'starting'
            ? LoaderCircle
            : sync.status === 'synced'
              ? Cloud
              : sync.status === 'offline'
                ? CloudOff
                : TriangleAlert;
    const warn =
        sync.status === 'error' ||
        sync.status === 'signed-out' ||
        sync.status === 'offline';

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <button
                    type="button"
                    className="flex max-w-56 items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
                    title={LABELS[sync.status]}
                >
                    <Icon
                        className={`size-4 shrink-0 ${
                            warn ? 'text-amber-500' : ''
                        } ${sync.status === 'syncing' ? 'animate-spin' : ''}`}
                    />
                    <UserRound className="size-4 shrink-0" />
                    <span className="truncate">{sync.email ?? '—'}</span>
                </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
                <DropdownMenuLabel className="font-normal">
                    <div className="text-xs text-muted-foreground">
                        Signed in as
                    </div>
                    <div className="truncate">{sync.email}</div>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="text-xs font-normal">
                    {LABELS[sync.status]}
                    {sync.pending > 0 && ` · ${sync.pending} not uploaded yet`}
                    {sync.lastSyncedAt && (
                        <div className="text-muted-foreground">
                            Last sync {sync.lastSyncedAt.toLocaleTimeString()}
                        </div>
                    )}
                    {sync.error && (
                        <div className="mt-1 text-amber-600">{sync.error}</div>
                    )}
                </DropdownMenuLabel>
                {sync.status === 'signed-out' ? (
                    <DropdownMenuItem
                        onClick={() => location.assign(signInUrl())}
                    >
                        Sign in again
                    </DropdownMenuItem>
                ) : (
                    <DropdownMenuItem onClick={() => void syncNow()}>
                        Sync now
                    </DropdownMenuItem>
                )}
                {legacy > 0 && (
                    <DropdownMenuItem onClick={() => void importLegacy()}>
                        Import {legacy} diagram(s) saved in this browser before
                        sign-in
                    </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                    onClick={() => location.assign(switchAccountUrl())}
                >
                    Switch account / sign out
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

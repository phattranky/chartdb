import React from 'react';
import { getState, signInUrl } from '@/lib/server-sync/engine';

/** Shown instead of the app when server storage is on but no account is known. */
export const SignInRequired: React.FC = () => {
    const { status, error } = getState();
    return (
        <div className="flex h-screen flex-col items-center justify-center gap-3 p-4 text-center text-sm">
            <p className="text-base font-medium">
                {status === 'signed-out'
                    ? 'You are not signed in.'
                    : 'ChartDB cannot reach its server.'}
            </p>
            {error && <p className="text-muted-foreground">{error}</p>}
            <a className="underline" href={signInUrl()}>
                Sign in
            </a>
        </div>
    );
};

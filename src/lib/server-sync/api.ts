// Thin client for the chartdb-api service (server/), reached through
// oauth2-proxy on the same origin. The session cookie authenticates.
import type { ServerItem } from './plan';

export class ApiError extends Error {
    constructor(
        public status: number,
        public body: Record<string, unknown>
    ) {
        super(`API ${status}: ${String(body?.error ?? '')}`);
    }
}

/** Network failure (offline, proxy down): retry later, keep local changes. */
export class OfflineError extends Error {}

const request = async <T>(
    method: string,
    path: string,
    body?: unknown
): Promise<T> => {
    const payload = body ? JSON.stringify(body) : undefined;
    let res: Response;
    try {
        res = await fetch(path, {
            method,
            credentials: 'same-origin',
            redirect: 'manual', // an expired session redirects to Google: treat as 401
            headers: body ? { 'content-type': 'application/json' } : {},
            body: payload,
            // Lets small writes finish while the page unloads (browsers cap keepalive
            // bodies at 64 KB). Larger ones are retried on the next visit.
            keepalive: (payload?.length ?? 0) < 60_000,
        });
    } catch (err) {
        throw new OfflineError(String(err));
    }
    if (res.type === 'opaqueredirect' || res.status === 401) {
        throw new ApiError(401, { error: 'not signed in' });
    }
    if (res.status >= 502 && res.status <= 504) {
        throw new OfflineError(`HTTP ${res.status}`);
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
        json = text ? JSON.parse(text) : {};
    } catch {
        throw new ApiError(res.status, { error: 'non-JSON response' });
    }
    if (!res.ok) {
        throw new ApiError(res.status, json);
    }
    return json as T;
};

export interface ServerDiagram extends ServerItem {
    data: string | null;
}

export interface ConflictBody {
    version: number;
    deleted: boolean;
    exists: boolean;
}

const enc = encodeURIComponent;

export const api = {
    me: () => request<{ email: string }>('GET', '/api/me'),
    list: () =>
        request<{ diagrams: ServerItem[] }>('GET', '/api/diagrams').then(
            (r) => r.diagrams
        ),
    get: (id: string) =>
        request<ServerDiagram>('GET', `/api/diagrams/${enc(id)}`),
    put: (id: string, baseVersion: number, name: string, data: string) =>
        request<{ version: number }>('PUT', `/api/diagrams/${enc(id)}`, {
            baseVersion,
            name,
            data,
        }),
    remove: (id: string, baseVersion: number) =>
        request<{ version: number }>(
            'DELETE',
            `/api/diagrams/${enc(id)}?baseVersion=${baseVersion}`
        ),
};

# ChartDB fork: sign-in and server storage

This fork of [chartdb/chartdb](https://github.com/chartdb/chartdb) (AGPL-3.0) adds
per-account server storage. It is deployed at chartdb.tega.vn by the `chartdb` role in
the personal-vps repo, behind oauth2-proxy (Google sign-in).

- Branch `tega` = an upstream release tag + the commits below. Releases are tagged
  `v<upstream>-tega.<n>`, e.g. `v1.21.0-tega.1`.
- Without `SERVER_STORAGE=true` the app behaves exactly like upstream (browser only).

## How it works

```
browser ──► oauth2-proxy (login, allowed emails) ──► chartdb      (this UI, nginx)
                                                └──► chartdb-api  (/api, server/, SQLite)
```

- **Accounts.** oauth2-proxy sends `X-Forwarded-Email` to the API, which keys every
  diagram by that email. In the browser each account gets its own IndexedDB database
  (`ChartDB:<email>`), so switching accounts never mixes diagrams.
- **Sync.** The browser database stays the working copy (fast editor, works offline).
  Dexie hooks notice every write and push the whole diagram as JSON, debounced
  (1.5 s, at most 10 s). Pulls happen on page load (before the editor opens), when
  the tab becomes visible again, every 5 minutes and when the network comes back.
- **Conflicts.** Every write names the server version it was based on. If another device
  changed the diagram in between, nothing is overwritten: the server copy is kept and
  the local one is saved as a new diagram named `… (conflict copy <time>)`.
  Deleted on one device and edited on another: the edit wins and the diagram stays.
- **Not synced:** per-browser view state (`config`, `diagram_filters`).
- **Before sign-in:** diagrams made in this browser before server storage was turned on
  stay in the old `ChartDB` database. The account menu offers to copy them into the
  signed-in account.

## Files changed vs upstream

| File | Change |
|---|---|
| `server/` | New: the API (Node ≥ 22.13, no dependencies, `node:sqlite`) + its Dockerfile and tests |
| `src/lib/server-sync/` | New: sync engine, pure sync planner, API client, React hooks, tests |
| `src/components/account-menu/` | New: account / sync status menu, sign-in screen |
| `src/context/storage-context/storage-provider.tsx` | DB name per account, `attachDatabase()`, wait for first pull |
| `src/main.tsx` | Resolve the account before rendering |
| `src/pages/editor-page/top-navbar/top-navbar.tsx` | `<AccountMenu />` |
| `src/dialogs/open-diagram-dialog/diagram-row-actions-menu/…` | `await deleteDiagram()` before the page change (upstream race: the delete could be aborted) |
| `default.conf.template`, `entrypoint.sh` | `SERVER_STORAGE` in `/config.js`; cache headers (page always revalidated, hashed `/assets/` cached, `/config.js` never) |
| `eslint.config.mjs`, `vitest.config.ts`, `.dockerignore` | Ignore `server/` (own tooling, own image) |

## Upgrading to a new upstream release

```sh
git fetch upstream --tags
git checkout tega && git rebase --onto vX.Y.Z vOLD tega   # or merge vX.Y.Z
npm ci && npx vitest run && npm run build
(cd server && npm test)
git tag vX.Y.Z-tega.1 && git push origin tega --tags
```

Then set `chartdb_version` in personal-vps and deploy.

Check after each upgrade:

1. **New Dexie tables.** If upstream stores a new kind of per-diagram object (a new table
   with `diagramId`), add it to `SYNCED_TABLES` in `src/lib/server-sync/engine.ts`. Until
   you do, sync switches itself off and the account menu says why. It never silently skips data.
2. **New `include*` option** in `StorageContext.getDiagram`: add it to `FULL` in the engine.
3. **`storage-provider.tsx` conflicts:** keep the 3 fork hooks (DB name, `attachDatabase`,
   `useServerSyncGate`).

## Local development

```sh
cd server && CHARTDB_DB_PATH=/tmp/chartdb.sqlite3 npm start   # API on :8080
```

The UI needs something in front that sets `X-Forwarded-Email` (oauth2-proxy in
production). For a quick local stack, use an nginx that proxies `/api/` to :8080 with
`proxy_set_header X-Forwarded-Email you@example.com;` and `/` to `npm run dev`, then
open it with `VITE_SERVER_STORAGE=true`.

## License

AGPL-3.0, like upstream. This repository is the source for the deployed version.

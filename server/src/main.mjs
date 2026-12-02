import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { openStore } from './store.mjs';
import { createHandler } from './app.mjs';

const dbPath = process.env.CHARTDB_DB_PATH || '/data/chartdb.sqlite3';
const port = Number(process.env.PORT || 8080);

mkdirSync(dirname(dbPath), { recursive: true });
const store = openStore(dbPath);
const server = createServer(createHandler(store));

server.listen(port, () => {
    console.log(`chartdb-api listening on :${port}, db ${dbPath}`);
});

const shutdown = () => {
    server.close(() => {
        store.close();
        process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

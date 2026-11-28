// Serve one capability server over stdio for deployment as a separate process:
//   npm run mcp:serve -- rules
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { calendarFrom, loadConfig, objectStoreKeyFor } from '@rw/core';
import { Store, connect } from '@rw/db';
import { ALL_SERVERS, buildMcpServer, fsObjectStore } from '../index.ts';

const name = process.argv[2];
const config = loadConfig();
const sql = await connect({ databaseUrl: config.DATABASE_URL, pgliteDir: config.PGLITE_DIR });
const store = new Store(sql);
const deps = {
  store, config, calendar: calendarFrom(config), now: () => new Date().toISOString(),
  objects: fsObjectStore(config.OBJECT_STORE_DIR, objectStoreKeyFor(config)),
  staging: fsObjectStore(config.FILING_STAGING_DIR, objectStoreKeyFor(config)),
  ruleTables: () => store.ruleTables(), templates: () => store.templates(), killSwitches: () => store.killSwitches(),
};
const def = ALL_SERVERS.map((m) => m(deps)).find((d) => d.name === name);
if (!def) {
  process.stderr.write(`Unknown server ${name}. Available: ${ALL_SERVERS.map((m) => m(deps).name).join(', ')}\n`);
  process.exit(2);
}
await buildMcpServer(def).connect(new StdioServerTransport());

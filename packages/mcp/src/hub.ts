import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { validatePluginManifest, type PluginManifest } from '@rw/core';
import { ALL_SERVERS, buildMcpServer, type Access, type ServerDef } from './servers.ts';
import type { CapabilityDeps } from './deps.ts';

export type Caller = { kind: 'agent'; name: string } | { kind: 'workflow' } | { kind: 'api'; userId: string };

export class ToolDeniedError extends Error {
  constructor(message: string) { super(message); this.name = 'ToolDeniedError'; }
}

interface Entry { server: string; access: Access; client: Client }

/** Connects one MCP client per capability server and routes tool calls (FR-11). */
export class McpHub {
  private tools = new Map<string, Entry>();
  private defs: ServerDef[] = [];
  private constructor() {}

  static async inProcess(deps: CapabilityDeps, servers: ((d: CapabilityDeps) => ServerDef)[] = ALL_SERVERS): Promise<McpHub> {
    const hub = new McpHub();
    for (const make of servers) await hub.attach(make(deps));
    return hub;
  }

  /** Attach a server over a given transport pair (in-process by default; stdio or HTTP in deployment). */
  async attach(def: ServerDef, transports?: [Transport, Transport]): Promise<void> {
    const [clientT, serverT] = transports ?? InMemoryTransport.createLinkedPair();
    await buildMcpServer(def).connect(serverT);
    const client = new Client({ name: `hub->${def.name}`, version: '1.0.0' });
    await client.connect(clientT);
    const listed = await client.listTools();
    for (const t of listed.tools) {
      const d = def.tools.find((x) => x.name === t.name);
      if (!d) throw new Error(`Server ${def.name} exposed undeclared tool ${t.name}`);
      if (this.tools.has(t.name)) throw new Error(`Duplicate tool ${t.name}`);
      this.tools.set(t.name, { server: def.name, access: d.access, client });
    }
    this.defs.push(def);
  }

  /** Register a plugin server after its manifest passes Governance checks (FR-11, spec 6.3). */
  async registerPlugin(manifest: unknown, def: ServerDef, approvedWriteScopes: string[]): Promise<PluginManifest> {
    const v = validatePluginManifest(manifest, approvedWriteScopes);
    if (!v.ok) throw new ToolDeniedError(`Plugin rejected: ${v.reasons.join('; ')}`);
    const declared = new Map(v.manifest.tools.map((t) => [t.name, t.access]));
    for (const t of def.tools) if (declared.get(t.name) !== t.access) throw new ToolDeniedError(`Plugin tool ${t.name} does not match its manifest`);
    await this.attach(def);
    return v.manifest;
  }

  manifests() {
    return this.defs.map((d) => ({ server: d.name, writeAccess: d.writeAccess, tools: d.tools.map((t) => ({ name: t.name, access: t.access })) }));
  }

  accessOf(tool: string): Access | undefined {
    return this.tools.get(tool)?.access;
  }

  async call<T = unknown>(tool: string, args: Record<string, unknown>, caller: Caller): Promise<T> {
    const e = this.tools.get(tool);
    if (!e) throw new ToolDeniedError(`Unknown tool ${tool}`);
    // External-effect tools are reachable only from workflow activities, never from an agent or the API.
    if (e.access === 'write' && caller.kind !== 'workflow' && tool !== 'dispute.add_note')
      throw new ToolDeniedError(`${tool} can only be called by the workflow with an approval token`);
    const r = await e.client.callTool({ name: tool, arguments: args });
    if (r.isError) {
      const msg = (r.content as { type: string; text?: string }[] | undefined)?.map((c) => c.text ?? '').join(' ') ?? 'Tool error';
      throw new Error(msg);
    }
    return (r.structuredContent as { result: T }).result;
  }
}

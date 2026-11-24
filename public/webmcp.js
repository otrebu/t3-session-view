/**
 * WebMCP Bridge & Tool Registry
 *
 * Registers tools with the standard browser WebMCP API (`navigator.modelContext`)
 * when available, and always mirrors them on `window.__webmcp` so external agents
 * (e.g. T3 Code `preview_evaluate`) can discover and invoke the exact same tools.
 */

class WebMCPRegistry {
  constructor() {
    this.tools = new Map();
    this.logs = [];
    this.listeners = new Set();
    this.nativeApi =
      typeof navigator !== 'undefined' &&
      navigator.modelContext &&
      typeof navigator.modelContext.registerTool === 'function'
        ? navigator.modelContext
        : null;
  }

  onUpdate(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch (err) {
        console.error('WebMCP listener error:', err);
      }
    }
  }

  log(entry) {
    this.logs.unshift({
      ts: new Date().toISOString().slice(11, 19),
      ...entry,
    });
    if (this.logs.length > 50) this.logs.length = 50;
    this.emit();
  }

  registerTool(def) {
    const wrappedExecute = async (args = {}) => {
      const started = performance.now();
      try {
        const result = await def.execute(args);
        this.log({
          kind: 'call',
          tool: def.name,
          args,
          ok: true,
          ms: Math.round(performance.now() - started),
        });
        return result;
      } catch (err) {
        this.log({
          kind: 'call',
          tool: def.name,
          args,
          ok: false,
          error: err.message,
          ms: Math.round(performance.now() - started),
        });
        throw err;
      }
    };

    const record = {
      name: def.name,
      description: def.description,
      inputSchema: def.inputSchema || { type: 'object', properties: {} },
      annotations: def.annotations || {},
      execute: wrappedExecute,
      nativeRegistered: false,
    };

    if (this.nativeApi) {
      try {
        this.nativeApi.registerTool({
          name: record.name,
          description: record.description,
          inputSchema: record.inputSchema,
          annotations: record.annotations,
          execute: async (input) => {
            const out = await wrappedExecute(input);
            return {
              content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
            };
          },
        });
        record.nativeRegistered = true;
      } catch (err) {
        this.log({
          kind: 'warn',
          tool: def.name,
          error: `native registerTool failed: ${err.message}`,
        });
      }
    }

    this.tools.set(def.name, record);
    this.emit();
  }

  status() {
    return {
      nativeWebMCP: Boolean(this.nativeApi),
      bridgeGlobal: 'window.__webmcp',
      toolCount: this.tools.size,
      tools: this.listTools(),
    };
  }

  listTools() {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
      nativeRegistered: t.nativeRegistered,
    }));
  }

  async callTool(name, args = {}) {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`Unknown WebMCP tool: ${name}`);
    }
    return await tool.execute(args);
  }
}

export const webmcp = new WebMCPRegistry();
window.__webmcp = {
  status: () => webmcp.status(),
  listTools: () => webmcp.listTools(),
  callTool: (name, args) => webmcp.callTool(name, args),
  getLogs: () => [...webmcp.logs],
};

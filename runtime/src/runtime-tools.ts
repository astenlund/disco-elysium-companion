import type { McpServerProvenance } from '@anthropic-ai/claude-agent-sdk';

/** The name under which the runtime registers its own in-process tool server with the hosted session. */
export const runtimeToolServer = 'companion';
export const runtimeTools = Object.freeze({ query: 'query_claims', save: 'save_claims' } as const);

/** The name by which the hosted session calls a tool of an MCP server. */
export function hostedToolName(server: string, tool: string): string { return `mcp__${server}__${tool}`; }

const admittedNames: ReadonlySet<string> = new Set(Object.values(runtimeTools).map(tool => hostedToolName(runtimeToolServer, tool)));

/**
 * Admits only the runtime's own tools. The source must be the SDK's, because a server configured outside the runtime could
 * use the same name.
 */
export function isRuntimeTool(name: string, server: McpServerProvenance | undefined): boolean {
  return server?.source === 'sdk' && server.name === runtimeToolServer && admittedNames.has(name);
}

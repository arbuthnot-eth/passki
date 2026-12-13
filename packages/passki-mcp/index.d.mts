/** Types for the standalone @passki/mcp stdio server (index.mjs). */
export interface PasskiMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export declare const TOOLS: PasskiMcpTool[];
export declare function executeTool(
  name: string,
  args?: Record<string, unknown>,
  fetchImpl?: typeof fetch,
): Promise<unknown>;
export declare function handleJsonRpc(
  msg: { jsonrpc?: string; id?: string | number | null; method: string; params?: Record<string, unknown> },
  fetchImpl?: typeof fetch,
): Promise<{
  jsonrpc: '2.0';
  id: string | number | null;
  // JSON-RPC result shape depends on the method (initialize / tools/list / tools/call)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result?: any;
  error?: { code: number; message: string };
} | null>;
export declare function createSignInChallenge(
  args?: { domain?: string; uri?: string; ttlSeconds?: number },
  now?: number,
): { domain: string; uri: string; nonce: string; issuedAt: string; expiresAt: string; expect: { domain: string; nonce: string }; how: string };

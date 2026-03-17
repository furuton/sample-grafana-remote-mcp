import { spawn, ChildProcess } from 'child_process';

export interface GrafanaMcpHttpProxyConfig {
  grafanaServiceAccountToken: string;
  grafanaUrl: string;
  mcpServerPort?: number;
}

export class GrafanaMcpHttpProxy {
  private mcpProcess: ChildProcess | null = null;
  private isInitialized = false;
  private mcpServerUrl: string;

  constructor(private config: GrafanaMcpHttpProxyConfig) {
    const port = config.mcpServerPort || 3001;
    this.mcpServerUrl = `http://localhost:${port}/mcp`;
  }

  private async initializeMcpServer(): Promise<void> {
    if (this.isInitialized && this.mcpProcess && !this.mcpProcess.killed) {
      console.log('MCP server already initialized and running, skipping initialization');
      return;
    }

    console.log(`MCP server needs initialization. Current state: initialized=${this.isInitialized}, process=${!!this.mcpProcess}, killed=${this.mcpProcess?.killed}`);

    if (this.mcpProcess && !this.mcpProcess.killed) {
      console.log('Killing existing MCP server process before restart');
      this.mcpProcess.kill();
      this.mcpProcess = null;
      await new Promise(resolve => setTimeout(resolve, 500));
    }

    const port = this.config.mcpServerPort || 3001;

    console.log(`Starting MCP server on port ${port} with Grafana URL: ${this.config.grafanaUrl}`);

    this.mcpProcess = spawn('mcp-grafana', ['-t', 'streamable-http', '--address', `0.0.0.0:${port}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GRAFANA_URL: this.config.grafanaUrl,
        GRAFANA_SERVICE_ACCOUNT_TOKEN: this.config.grafanaServiceAccountToken
      }
    });

    this.mcpProcess.stdout?.on('data', (data) => {
      console.log('MCP Server STDOUT:', data.toString().trim());
    });

    this.mcpProcess.stderr?.on('data', (data) => {
      console.error('MCP Server STDERR:', data.toString().trim());
    });

    this.mcpProcess.on('exit', (code, signal) => {
      console.log(`MCP server exited with code ${code}, signal ${signal}`);
      this.isInitialized = false;
    });

    this.mcpProcess.on('error', (error) => {
      console.error('MCP server spawn error:', error);
      this.isInitialized = false;
    });

    console.log(`MCP process PID: ${this.mcpProcess.pid}`);
    await this.waitForServer();
    this.isInitialized = true;
  }

  private async waitForServer(): Promise<void> {
    const maxRetries = 10;
    const retryDelay = 500;

    console.log(`Waiting for MCP server to start at ${this.mcpServerUrl}`);
    
    for (let i = 0; i < maxRetries; i++) {
      try {
        const response = await fetch(`${this.mcpServerUrl}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 })
        });
        
        // Accept 400 as "server is running" - v0.8.2 returns 400 "Invalid session ID"
        if (response.ok || response.status === 400) {
          console.log('MCP server is ready!');
          return;
        }
      } catch (error) {
        console.log(`Connection attempt ${i + 1} failed:`, error instanceof Error ? error.message : error);
      }
      await new Promise(resolve => setTimeout(resolve, retryDelay));
    }
    throw new Error('MCP server failed to start');
  }

  /** Copy relevant headers (especially Mcp-Session-Id) between proxy hops */
  private copyMcpHeaders(from: Headers, to: Headers): void {
    const headersToCopy = ['mcp-session-id', 'content-type', 'cache-control'];
    for (const name of headersToCopy) {
      const value = from.get(name);
      if (value) {
        to.set(name, value);
      }
    }
  }

  /**
   * Read an SSE stream and extract JSON-RPC message(s) from "event: message" data lines.
   * Returns the last JSON-RPC response found (the one with a result/error).
   */
  private async consumeSseStream(response: globalThis.Response): Promise<string | null> {
    const text = await response.text();
    console.log(`SSE stream raw length: ${text.length}`);

    // Parse SSE events – look for "data:" lines
    const messages: string[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('data:')) {
        const payload = trimmed.slice(5).trim();
        if (payload) messages.push(payload);
      }
    }

    console.log(`SSE stream contained ${messages.length} data message(s)`);

    // Return the last message that looks like a JSON-RPC response (has "id")
    for (let i = messages.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(messages[i]);
        if (parsed.id !== undefined) return messages[i];
      } catch { /* skip non-JSON */ }
    }
    // Fallback: return last message
    return messages.length > 0 ? messages[messages.length - 1] : null;
  }

  /**
   * Full Streamable HTTP proxy – supports POST, GET (SSE), and DELETE.
   * Forwards all MCP-relevant headers so session management works end-to-end.
   *
   * For POST requests: if the upstream returns SSE, we buffer the stream and
   * extract the JSON-RPC response so the client gets a clean JSON reply.
   * For GET requests: we stream SSE through as-is (used by MCP Inspector).
   */
  async handleMcpRequest(requestBody: any, method?: string, incomingHeaders?: Record<string, string>): Promise<Response> {
    await this.initializeMcpServer();

    const reqMethod = (method || 'POST').toUpperCase();
    console.log(`Proxying ${reqMethod} to MCP server`);

    try {
      // Build headers to forward to the internal mcp-grafana server
      const forwardHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
      };

      // Forward Mcp-Session-Id from the client if present
      if (incomingHeaders?.['mcp-session-id']) {
        forwardHeaders['Mcp-Session-Id'] = incomingHeaders['mcp-session-id'];
      }

      // Forward Accept header from client so upstream can choose response format
      if (incomingHeaders?.['accept']) {
        forwardHeaders['Accept'] = incomingHeaders['accept'];
      }

      let fetchInit: RequestInit;

      if (reqMethod === 'GET') {
        // SSE stream – no body
        forwardHeaders['Accept'] = 'text/event-stream';
        delete forwardHeaders['Content-Type'];
        fetchInit = {
          method: 'GET',
          headers: forwardHeaders,
        };
      } else if (reqMethod === 'DELETE') {
        fetchInit = {
          method: 'DELETE',
          headers: forwardHeaders,
        };
      } else {
        // POST (default)
        fetchInit = {
          method: 'POST',
          headers: forwardHeaders,
          body: JSON.stringify(requestBody),
        };
      }

      const response = await fetch(this.mcpServerUrl, fetchInit);

      console.log(`MCP server response: ${response.status} ${response.statusText}`);

      // Build response headers – copy session id and content-type from upstream
      const respHeaders = new Headers();
      this.copyMcpHeaders(response.headers, respHeaders);

      const contentType = response.headers.get('content-type') || '';

      // For GET requests returning SSE, stream through as-is (MCP Inspector needs this)
      if (reqMethod === 'GET' && contentType.includes('text/event-stream') && response.body) {
        respHeaders.set('content-type', 'text/event-stream');
        respHeaders.set('cache-control', 'no-cache');
        respHeaders.set('connection', 'keep-alive');
        return new Response(response.body as any, {
          status: response.status,
          headers: respHeaders,
        });
      }

      // For POST requests returning SSE, buffer and extract JSON-RPC response
      if (reqMethod === 'POST' && contentType.includes('text/event-stream')) {
        console.log('POST returned SSE – buffering and extracting JSON-RPC response');
        const jsonBody = await this.consumeSseStream(response);
        if (jsonBody) {
          respHeaders.set('content-type', 'application/json');
          console.log(`Extracted JSON-RPC response length: ${jsonBody.length}`);
          return new Response(jsonBody, {
            status: response.status,
            headers: respHeaders,
          });
        }
        // If we couldn't extract anything, fall through to return empty
        console.warn('Could not extract JSON-RPC response from SSE stream');
      }

      const responseBody = await response.text();
      console.log(`MCP server response body length: ${responseBody.length}`);

      return new Response(responseBody, {
        status: response.status,
        statusText: response.statusText,
        headers: respHeaders,
      });
    } catch (error) {
      console.error(`MCP server request failed:`, error);
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    if (this.mcpProcess) {
      this.mcpProcess.kill();
      this.mcpProcess = null;
      this.isInitialized = false;
    }
  }
}

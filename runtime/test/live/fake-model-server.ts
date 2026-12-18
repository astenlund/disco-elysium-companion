import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// A local stand-in for the Messages API that the provider reaches through ANTHROPIC_BASE_URL. Each reply is chosen by a
// script from the request, so a probe can make the provider receive a native tool request the model would not emit, such
// as one for a tool the session was not offered. The server records a bounded summary of each request. It never records
// request headers, which carry the account's credential, or message text, which carries account context the provider attaches.

const bodyLimit = 8388608;
const textLimit = 4000;

export type ScriptedReply =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tool_use'; readonly id: string; readonly name: string; readonly input: Readonly<Record<string, unknown>> };

/** A tool result block of the request's last user message, as the provider returned it to the model. */
export interface RecordedToolResult { readonly toolUseId: string; readonly isError: boolean; readonly text: string }

export interface RecordedRequest {
  readonly sequence: number;
  // The caller's label when the request arrived, such as the probe phase then running.
  readonly label: string | null;
  readonly method: string;
  readonly path: string;
  readonly stream: boolean;
  readonly model: string | null;
  // The tool names the request offered the model; null when it carried no tool list.
  readonly tools: readonly string[] | null;
  readonly toolResults: readonly RecordedToolResult[];
  readonly reply: ScriptedReply | null;
}

export type RequestSummary = Omit<RecordedRequest, 'reply' | 'sequence' | 'label'>;
export type ReplyScript = (request: RequestSummary) => ScriptedReply;

function truncate(text: string): string {
  return text.length <= textLimit ? text : `${text.slice(0, textLimit)}...[${text.length} chars]`;
}

/** The parts of a Messages request body that a script and a probe judge, with every text bounded. */
export function summarizeRequest(method: string, path: string, body: unknown): RequestSummary {
  const value = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {};
  const tools = Array.isArray(value.tools) ? value.tools.map(tool => tool !== null && typeof tool === 'object' ? String((tool as Record<string, unknown>).name ?? '') : '') : null;
  const messages = Array.isArray(value.messages) ? value.messages as unknown[] : [];
  const last = [...messages].reverse().find(message => message !== null && typeof message === 'object' && (message as Record<string, unknown>).role === 'user') as Record<string, unknown> | undefined;
  const content = last?.content;
  const toolResults: RecordedToolResult[] = Array.isArray(content) ? content.flatMap(block => {
    if (block === null || typeof block !== 'object') { return []; }
    const item = block as Record<string, unknown>;
    if (item.type !== 'tool_result' || typeof item.tool_use_id !== 'string') { return []; }

    return [{ toolUseId: item.tool_use_id, isError: item.is_error === true, text: truncate(typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? '')) }];
  }) : [];

  return { method, path, stream: value.stream === true, model: typeof value.model === 'string' ? value.model : null, tools, toolResults };
}

/** The server-sent events of one streamed assistant message that carries the reply. */
export function streamEvents(reply: ScriptedReply, model: string): string {
  const id = `msg_${randomUUID().replaceAll('-', '')}`;
  const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const events: [string, unknown][] = [['message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } }]];
  if (reply.kind === 'text') {
    events.push(['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.text } }]);
  } else {
    events.push(['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: reply.id, name: reply.name, input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.input) } }]);
  }
  events.push(['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: reply.kind === 'text' ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', { type: 'message_stop' }]);

  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

/** The complete, unstreamed assistant message that carries the reply. */
export function messageBody(reply: ScriptedReply, model: string): Record<string, unknown> {
  const content = reply.kind === 'text' ? [{ type: 'text', text: reply.text }] : [{ type: 'tool_use', id: reply.id, name: reply.name, input: reply.input }];

  return { id: `msg_${randomUUID().replaceAll('-', '')}`, type: 'message', role: 'assistant', model, content, stop_reason: reply.kind === 'text' ? 'end_turn' : 'tool_use',
    stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
}

export class FakeModelServer {
  readonly requests: RecordedRequest[] = [];
  private readonly server: http.Server;
  private readonly script: ReplyScript;
  private readonly label: () => string | null;

  private constructor(script: ReplyScript, label: () => string | null) {
    this.script = script;
    this.label = label;
    this.server = http.createServer((request, response) => { void this.handle(request, response); });
  }

  /** Starts a server on a free loopback port; label names what each request is recorded under when it arrives. */
  static async start(script: ReplyScript, label: () => string | null = () => null): Promise<FakeModelServer> {
    const fake = new FakeModelServer(script, label);
    await new Promise<void>((resolve, reject) => {
      fake.server.once('error', reject);
      fake.server.listen(0, '127.0.0.1', () => { fake.server.off('error', reject); resolve(); });
    });

    return fake;
  }

  get baseUrl(): string { return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`; }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const route = (request.url ?? '').split('?')[0] ?? '';
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > bodyLimit) { response.writeHead(413).end(); return; }
      chunks.push(chunk as Buffer);
    }
    let body: unknown = null;
    try { body = chunks.length === 0 ? null : JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
    const summary = summarizeRequest(request.method ?? '', route, body);
    const sequence = this.requests.length + 1;
    const label = this.label();
    if (request.method === 'POST' && route.endsWith('/v1/messages/count_tokens')) {
      this.requests.push({ ...summary, sequence, label, reply: null });
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens: 1 }));
      return;
    }
    if (request.method !== 'POST' || !route.endsWith('/v1/messages')) {
      this.requests.push({ ...summary, sequence, label, reply: null });
      response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'Not found' } }));
      return;
    }
    const reply = this.script(summary);
    this.requests.push({ ...summary, sequence, label, reply });
    const model = summary.model ?? 'fake-model';
    if (summary.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }).end(streamEvents(reply, model));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(messageBody(reply, model)));
  }
}

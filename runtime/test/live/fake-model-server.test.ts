import assert from 'node:assert/strict';
import test from 'node:test';

import { FakeModelServer, messageBody, streamEvents, summarizeRequest, type ScriptedReply } from './fake-model-server.ts';

const toolUse: ScriptedReply = { kind: 'tool_use', id: 'toolu_1', name: 'Glob', input: { pattern: '*.md' } };

/** The type and data of each server-sent event in a stream body. */
function parseEvents(body: string): { event: string; data: Record<string, unknown> }[] {
  return body.split('\n\n').filter(chunk => chunk.length > 0).map(chunk => {
    const [eventLine, dataLine] = chunk.split('\n');

    return { event: eventLine!.replace('event: ', ''), data: JSON.parse(dataLine!.replace('data: ', '')) as Record<string, unknown> };
  });
}

test('summarizes the offered tools and the last user message\'s tool results, and none of the message text the provider attaches', () => {
  // Arrange
  const attached = 'The user\'s email address is player@example.com. Git user: Player.';
  const body = { model: 'claude-sonnet-5-5', stream: true, system: 'secret system prompt', tools: [{ name: 'Read' }, { name: 'Write' }], messages: [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Glob', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'No such tool available: Glob' }, { type: 'text', text: attached }] },
  ] };

  // Act
  const summary = summarizeRequest('POST', '/v1/messages', body);
  const empty = summarizeRequest('GET', '/v1/models', null);

  // Assert
  assert.deepEqual(summary, { method: 'POST', path: '/v1/messages', stream: true, model: 'claude-sonnet-5-5', tools: ['Read', 'Write'],
    toolResults: [{ toolUseId: 'toolu_1', isError: true, text: 'No such tool available: Glob' }] });
  assert.equal(JSON.stringify(summary).includes('player@example.com'), false);
  assert.deepEqual(empty, { method: 'GET', path: '/v1/models', stream: false, model: null, tools: null, toolResults: [] });
});

test('streams a tool request as one tool_use block whose input arrives as JSON and whose message stops for tool use', () => {
  // Arrange
  const model = 'claude-sonnet-5-5';

  // Act
  const events = parseEvents(streamEvents(toolUse, model));

  // Assert
  assert.deepEqual(events.map(item => item.event), ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
  assert.deepEqual(events[1]!.data.content_block, { type: 'tool_use', id: 'toolu_1', name: 'Glob', input: {} });
  assert.deepEqual(JSON.parse((events[2]!.data.delta as { partial_json: string }).partial_json), { pattern: '*.md' });
  assert.equal((events[4]!.data.delta as { stop_reason: string }).stop_reason, 'tool_use');
});

test('streams text with an end_turn stop, and builds the same replies unstreamed', () => {
  // Arrange
  const reply: ScriptedReply = { kind: 'text', text: 'RESULT=ERROR' };

  // Act
  const events = parseEvents(streamEvents(reply, 'm'));
  const text = messageBody(reply, 'm');
  const tool = messageBody(toolUse, 'm');

  // Assert
  assert.deepEqual(events[2]!.data.delta, { type: 'text_delta', text: 'RESULT=ERROR' });
  assert.equal((events[4]!.data.delta as { stop_reason: string }).stop_reason, 'end_turn');
  assert.deepEqual([text.content, text.stop_reason], [[{ type: 'text', text: 'RESULT=ERROR' }], 'end_turn']);
  assert.deepEqual([tool.content, tool.stop_reason], [[{ type: 'tool_use', id: 'toolu_1', name: 'Glob', input: { pattern: '*.md' } }], 'tool_use']);
});

test('answers messages through the script, counts tokens, refuses other routes and records each request under its label', async () => {
  // Arrange
  let label = 'control';
  const server = await FakeModelServer.start(request => request.toolResults.length === 0 ? toolUse : { kind: 'text', text: 'done' }, () => label);
  const post = (route: string, body: unknown) => fetch(`${server.baseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify(body) });
  try {
    // Act
    const streamed = await (await post('/v1/messages?beta=true', { model: 'm', stream: true, tools: [{ name: 'Read' }], messages: [{ role: 'user', content: 'go' }] })).text();
    label = 'native-glob';
    const plain = await (await post('/v1/messages', { model: 'm', messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'no' }] }] })).json();
    const counted = await (await post('/v1/messages/count_tokens', { messages: [] })).json();
    const missing = await fetch(`${server.baseUrl}/v1/models`);

    // Assert
    assert.equal(parseEvents(streamed)[1]!.data.content_block !== undefined, true);
    assert.deepEqual((plain as { content: unknown }).content, [{ type: 'text', text: 'done' }]);
    assert.deepEqual(counted, { input_tokens: 1 });
    assert.equal(missing.status, 404);
    assert.deepEqual(server.requests.map(request => [request.sequence, request.label, request.path, request.reply?.kind ?? null]),
      [[1, 'control', '/v1/messages', 'tool_use'], [2, 'native-glob', '/v1/messages', 'text'], [3, 'native-glob', '/v1/messages/count_tokens', null], [4, 'native-glob', '/v1/models', null]]);
    assert.equal(JSON.stringify(server.requests).includes('secret'), false);
  } finally {
    await server.close();
  }
});

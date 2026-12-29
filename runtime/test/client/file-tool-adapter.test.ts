import assert from 'node:assert/strict';
import test from 'node:test';
import type { PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';

import type { PathInspector } from '../../src/admission.ts';
import { FileToolAdapter } from '../../src/file-tool-adapter.ts';
import type { ToolBoundary } from '../../src/tool-boundary.ts';

const supervisor = { spawn: () => { throw new Error('No provider process expected.'); }, verifyQuiescent: async () => {},
  verifyOwnedLive: async () => { throw new Error('No provider process expected.'); } };

async function decisions(boundary: ToolBoundary, tools: readonly string[]): Promise<(string | undefined)[]> {
  const decided = [];
  for (const tool of tools) {
    const input = { hook_event_name: 'PreToolUse', session_id: 'session', transcript_path: '', cwd: 'C:/fixture', tool_name: tool, tool_use_id: tool,
      tool_input: { file_path: 'C:/fixture/notes.md' } } as PreToolUseHookInput;
    const output = await boundary.pre(input, tool, { signal: new AbortController().signal });
    assert.ok('hookSpecificOutput' in output && output.hookSpecificOutput?.hookEventName === 'PreToolUse');
    decided.push(output.hookSpecificOutput.permissionDecision);
  }

  return decided;
}

test('the production adapter refuses every file tool without disabling web or dialogs', async () => {
  // Arrange
  const adapter = await FileToolAdapter.create({ companionRoot: 'C:/fixture',
    inspector: { inspect: async () => { throw new Error('No admitted root.'); }, idle: async () => {} } as unknown as PathInspector,
    supervisor, isActive: () => true, dialogsAvailable: () => true });
  const boundary = adapter.boundary('provider');

  // Act
  const fileDecisions = await decisions(boundary, ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash']);
  const otherDecisions = await decisions(boundary, ['WebSearch', 'WebFetch', 'AskUserQuestion']);

  // Assert
  assert.deepEqual(fileDecisions, ['deny', 'deny', 'deny', 'deny', 'deny', 'deny']);
  assert.deepEqual(otherDecisions, ['allow', 'allow', 'allow']);
  await adapter.close();
});

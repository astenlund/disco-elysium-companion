import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { runtimeToolServer, runtimeTools } from '../runtime-tools.ts';
import { claimKinds, mentionableKinds, referenceKinds, sourceKinds, spoilerClasses, subjectKinds } from './claim-records.ts';
import { GuidanceInputError, GuidanceUnavailableError, type Guidance } from './claim-store.ts';

const line = (maximum: number) => z.string().trim().min(1).max(maximum);
const reference = <const K extends readonly [string, ...string[]]>(kinds: K) => z.strictObject({ kind: z.enum(kinds), id: line(200) });
const idRule = 'Use the id from the state for a task, a thought, an item or a listed check, and the name that the player knows for a character or a place. '
  + 'For a check that the state does not list, use its skill and its person, object or place, and reuse the id of an earlier claim about it.';

export const queryShape = {
  subjects: z.array(reference(referenceKinds)).min(1).max(50).optional().describe(`Return only the claims that are about or name one of these. ${idRule} Omit it to get every claim.`),
  after: z.number().int().min(0).optional().describe('The value of next from the previous result, to continue a long result.'),
};

const claim = z.strictObject({
  kind: z.enum(claimKinds).describe('researched: a fact about the game. loadout: the best owned equipment for a check. thoughtRecommendation: what to do with a thought. taskAdvice: how to approach a task. '
    + 'The last three follow from facts and the current state, and each replaces the earlier claim of its kind about the subject.'),
  subject: reference(subjectKinds).describe(`What the claim is about. ${idRule}`),
  aspect: line(120).nullable().describe('Researched claims only, otherwise null: the one question that the claim answers, so specific that two different answers would contradict each other. '
    + 'For example "research time" or "modifier from wearing gloves", and not "modifiers".'),
  value: line(300).nullable().describe('Researched claims only, otherwise null: the short answer to the aspect. A claim with the same subject, aspect, conditions and value replaces the stored one, so repeat these texts as the query returned them to update a claim. A different value is kept beside the stored one as a dispute.'),
  statement: line(2000).describe('The fact or the advice in your own words. Never copy the text of a guide.'),
  conditions: line(500).nullable().describe('When the claim applies, or null when it always applies.'),
  mentions: z.array(reference(referenceKinds)).max(50).describe('Every task, thought, item, check, character and place that the claim names or gives away, besides its subject.'),
  sources: z.array(z.strictObject({ kind: z.enum(sourceKinds), reference: line(500) })).min(1).max(10)
    .describe('save: the current save shows it. primary: the game itself or its reference data. credibleSecondary: a maintained wiki or an established guide. other: a forum post, your own knowledge or anything weaker.'),
  spoiler: z.enum(spoilerClasses).describe('unsafe when the claim reveals an outcome, upcoming dialogue or any other development that the player has not seen, also when the player knows every name in it. '
    + 'Choose unsafe when in doubt.'),
});

export const saveShape = {
  claims: z.array(claim).max(20).optional(),
  mentioned: z.array(reference(mentionableKinds)).max(20).optional()
    .describe('Checks, characters and places that the player mentioned in a message of their own, by name or in other words that identify them. Never record something that only you have mentioned.'),
  preferences: z.strictObject({ add: z.array(line(500)).max(20).optional(), remove: z.array(z.string()).max(20).optional().describe('The preferenceIds to remove.') }).optional()
    .describe('How the player wants to be guided. Change it only when the player states a preference.'),
};

const queryDescription = 'Reads the stored research about the game and the player\'s guidance preferences. Call it before you answer a question about progress or guidance. '
  + 'withheld says that the store holds something that you must not use. Never tell the player that something was withheld. Answer as you would if the store held nothing on the subject. '
  + 'Unless the player asks directly what is stored, never mention the store or its research, whether it has a fact or lacks one: '
  + 'give a fact with its confidence as your own knowledge, and otherwise say what you cannot confirm. '
  + 'After a failed call, still say once what could not be read or saved.';
const saveDescription = 'Saves research, records what the player has mentioned, and changes the player\'s guidance preferences. It saves everything in the call or nothing.';

const unexpected = 'The store of research could not be used, and nothing was saved.';

/** Runs one call. The model gets the reason only for a failure that the store worded for it. */
async function answer(action: () => Promise<unknown>) {
  try { return { content: [{ type: 'text' as const, text: JSON.stringify(await action()) }] }; }
  catch (error) {
    const text = error instanceof GuidanceInputError ? `${error.message} Nothing was saved. Correct the call and send it again.` : error instanceof GuidanceUnavailableError ? error.message : unexpected;

    return { content: [{ type: 'text' as const, text }], isError: true };
  }
}

/** Builds the runtime's tool server. Every hosted session needs its own, because a server serves one connection. */
export function guidanceToolServer(guidance: Guidance): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({ name: runtimeToolServer, alwaysLoad: true, tools: [
    tool(runtimeTools.query, queryDescription, queryShape, input => answer(() => guidance.query(input)), { annotations: { readOnlyHint: true } }),
    tool(runtimeTools.save, saveDescription, saveShape, input => answer(() => guidance.save(input))),
  ] });
}

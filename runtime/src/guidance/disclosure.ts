import type { Claim, GuidanceDocument, Reference } from './claim-records.ts';
import type { GameState } from './game-state.ts';

/** Reduces a name or a text to its words, so that case, punctuation and the separators of an area id do not matter. */
function words(text: string): readonly string[] {
  return text.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 0);
}

/** Whether two names or preferences hold the same words in the same order. */
export function sameWords(left: string, right: string): boolean { return words(left).join(' ') === words(right).join(' '); }

/** Whether two texts of a claim differ at most in case and spacing. Every sign counts, because "+1" and "-1" are different answers. */
export function sameText(left: string | null, right: string | null): boolean {
  const plain = (text: string | null): string | undefined => text?.normalize('NFC').toLowerCase().trim().replaceAll(/\p{White_Space}+/gu, ' ');

  return plain(left) === plain(right);
}

/** Whether the text holds the whole name as consecutive words. A name without words is never found. */
export function namedIn(name: string, text: string): boolean {
  const wanted = words(name);

  return wanted.length > 0 && ` ${words(text).join(' ')} `.includes(` ${wanted.join(' ')} `);
}

/** Whether the player has met or named what the reference stands for, as the design's table of discovered subjects defines it. */
export function isDiscovered(reference: Reference, state: GameState, document: GuidanceDocument): boolean {
  const { kind, id } = reference;
  const mentioned = document.mentions.some(mention => mention.kind === kind && (kind === 'check' ? mention.id === id : namedIn(id, mention.id)));
  const inTitle = (): boolean => [...state.tasks.values()].some(title => namedIn(id, title));
  switch (kind) {
    case 'task': return state.tasks.has(id);
    case 'thought': return state.thoughts.has(id);
    case 'item': return state.items.has(id);
    case 'check': return mentioned || state.checks.has(id) || document.checks.some(check => check.id === id);
    case 'character': return mentioned || inTitle() || [...state.party, ...[...state.checks.values()].map(check => check.owner), ...document.checks.map(check => check.owner)]
      .some(name => name !== null && namedIn(id, name));
    case 'place': return mentioned || inTitle() || [state.area, ...document.places.map(place => place.id)].some(name => name !== null && namedIn(id, name));
  }
}

/** A claim is released only when it is classified as safe and the player has discovered everything that it names. */
export function isReleased(claim: Claim, state: GameState, document: GuidanceDocument): boolean {
  return claim.spoiler === 'safe' && [claim.subject, ...claim.mentions].every(reference => isDiscovered(reference, state, document));
}

import { asInteger, isObject, stringifyJson, type JsonValue } from '../json.ts';
import { bytesHash } from '../storage.ts';

export interface ListedCheck { readonly skill: string; readonly status: string; readonly owner: string | null }

/**
 * The parts of the state that a derived claim can depend on. A claim is stale when a part that it used has changed. The skills
 * include health and morale, because the adapter reads those two from the values of Endurance and Volition.
 */
export const stateInputs = ['skills', 'points', 'money', 'inventory', 'thoughts', 'party', 'reputation', 'tasks', 'checks', 'time', 'place'] as const;
export type StateInput = typeof stateInputs[number];

/** What the guidance store reads from one accepted save digest. */
export interface GameState {
  readonly adapterVersion: number;
  readonly generatedAt: string;
  readonly area: string | null;
  /** Task and subtask ids with their titles. */
  readonly tasks: ReadonlyMap<string, string>;
  readonly thoughts: ReadonlySet<string>;
  readonly items: ReadonlySet<string>;
  readonly checks: ReadonlyMap<string, ListedCheck>;
  /** The names of the characters in the party. */
  readonly party: readonly string[];
  readonly inputs: Readonly<Record<StateInput, string>>;
}

// The digest marks each possible companion with a Boolean, so the names come from here.
const partyNames: Readonly<Record<string, string>> = { kimInParty: 'Lieutenant Kim Kitsuragi', cunoInParty: 'Cuno' };

const text = (value: JsonValue | undefined): string | null => typeof value === 'string' && value.length > 0 ? value : null;
const texts = (value: JsonValue | undefined): readonly string[] => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
export const stateInputHash = (value: unknown): string => bytesHash(Buffer.from(stringifyJson(value ?? null, 'state-event'), 'utf8'));

function collectTasks(value: JsonValue | undefined, tasks: Map<string, string>): void {
  if (!Array.isArray(value)) { return; }
  for (const task of value) {
    if (!isObject(task)) { continue; }
    const id = text(task['id']);
    if (id !== null) { tasks.set(id, text(task['title']) ?? ''); }
    collectTasks(task['subobjectives'], tasks);
  }
}

/**
 * Reads an accepted digest of the Disco Elysium adapter. Returns null when a part that every decision needs is missing, so
 * that the store withholds its claims. A digest of an adapter version that lists no checks yields no checks.
 */
export function readGameState(digest: JsonValue): GameState | null {
  if (!isObject(digest)) { return null; }
  const { session, character, inventory, objectives, extra } = digest;
  const adapterVersion = asInteger(digest['adapterVersion']);
  const generatedAt = text(digest['generatedAt']);
  if (adapterVersion === undefined || generatedAt === null || !isObject(session) || !isObject(character) || !isObject(inventory) || !Array.isArray(objectives)
    || !isObject(extra) || !isObject(extra['thoughts']) || !isObject(extra['party']) || !isObject(extra['whiteChecks'])) { return null; }
  const thoughts = extra['thoughts'];
  const party = extra['party'];
  const listed = extra['whiteChecks']['listed'];
  const checks = new Map<string, ListedCheck>();
  for (const [id, check] of isObject(listed) ? Object.entries(listed) : []) {
    if (!isObject(check)) { return null; }
    const skill = text(check['skill']);
    const status = text(check['status']);
    if (skill === null || status === null) { return null; }
    checks.set(id, { skill, status, owner: text(check['owner']) });
  }
  const tasks = new Map<string, string>();
  collectTasks(objectives, tasks);

  return {
    adapterVersion, generatedAt, area: text(session['location']), tasks, checks,
    thoughts: new Set(Object.values(thoughts).flatMap(texts)),
    items: new Set([...texts(inventory['owned']), ...texts(inventory['equipped'])]),
    party: Object.entries(partyNames).filter(([flag]) => party[flag] === true).map(([, name]) => name),
    inputs: {
      skills: stateInputHash(character['skills']), points: stateInputHash(character['unspentPoints']), money: stateInputHash(character['money']), reputation: stateInputHash(extra['reputation']),
      time: stateInputHash([session['day'] ?? null, session['time'] ?? null]), place: stateInputHash(session['location']), thoughts: stateInputHash(thoughts), party: stateInputHash(party),
      inventory: stateInputHash([texts(inventory['owned']), texts(inventory['equipped'])]), tasks: stateInputHash(objectives), checks: stateInputHash(listed),
    },
  };
}

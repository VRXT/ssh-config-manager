/**
 * Where the Scripts list sits when nobody chose a place, and whether it is put there now.
 *
 * The list is a view of the extension's own tab in the bottom panel; the editor only lets it be
 * moved next to the terminal with a command. So the default place (next to the terminal) is
 * reached by one automatic move, once per profile, and what came of it is written down.
 *
 * Nothing here touches the editor: the wiring hands in what it read (the setting, what is
 * recorded, what the editor can do at this moment) and carries out the answer.
 */
import { SCRIPT_LOCATIONS, ScriptLocation } from './scriptTypes';

/** where the list sits when the setting `scripts.location` is set nowhere */
export const DEFAULT_LOCATION: ScriptLocation = 'terminal';

/** globalState: what came of putting the list in its default place, a PlaceRecord */
export const AUTO_PLACE_KEY = 'scripts.autoPlace';
/** globalState: the place the extension last put the list in (also when the editor could not move it there) */
export const LOCATION_KEY = 'scripts.locationApplied';

/**
 * - `moved`: the list was put next to the terminal by itself
 * - `kept`: an earlier build had put the list somewhere when the user chose that place: it stays there
 * - `unavailable`: this editor has no command to move a view: the list stays in its own tab
 * - `chosen`: the user chose a place (the setting, "Move Scripts Panel…", the settings page or the wizard)
 */
export const PLACE_RECORDS = ['moved', 'kept', 'unavailable', 'chosen'] as const;
export type PlaceRecord = (typeof PLACE_RECORDS)[number];

export interface PlaceFacts {
  /**
   * The setting `scripts.location` as the user settings have it. Not the default: `undefined` when it is
   * not set. (The setting cannot be set for a workspace: the place of a view is one for the whole profile.)
   */
  setting?: unknown;
  /** globalState `scripts.autoPlace` */
  record?: unknown;
  /** globalState `scripts.locationApplied` */
  applied?: unknown;
}

export interface PlaceMoment {
  /** the editor has the command that moves a view */
  canMove: boolean;
  /** this window is the one the user is in: of several windows only one acts */
  focused: boolean;
  /**
   * The move can be made without the editor showing anything new. It ends with the editor opening
   * the Terminal tab and putting the cursor into the terminal, so this is true only when the extension
   * has just done exactly that itself, or when the user opened the list or asked for it.
   */
  quiet: boolean;
}

/**
 * - `move`: put the list next to the terminal now, record `moved` first, then tell the user once
 * - `wait`: not now; ask again at the next moment (the extension shows a terminal, the list is shown or asked for)
 * - `kept`, `unavailable`, `chosen`: nothing is moved, now or later; record this word
 * - `done`: decided before; nothing to do, nothing to record
 */
export type PlaceStep = 'move' | 'wait' | 'kept' | 'unavailable' | 'chosen' | 'done';

const isLocation = (v: unknown): v is ScriptLocation => (SCRIPT_LOCATIONS as readonly unknown[]).includes(v);
const isRecord = (v: unknown): v is PlaceRecord => (PLACE_RECORDS as readonly unknown[]).includes(v);

/**
 * An earlier build put the list somewhere because the user chose that place, and no place is set now: it stays there.
 * That build also left a mark (`scripts.placed`) the first time the list was merely shown, whatever was answered
 * to its question "Where do you want the Scripts list?". That mark is no choice and is not read any more.
 */
const fromBefore = (f: PlaceFacts) => isLocation(f.applied);

/**
 * What is recorded settles it. `kept` is only ever written beside a place that was applied; without one it
 * was written for the mark alone, by a build that was never released, and settles nothing.
 */
const decided = (f: PlaceFacts) => isRecord(f.record) && (f.record !== 'kept' || fromBefore(f));

/**
 * Whether the list is put next to the terminal by itself now. Asked a moment after start-up and
 * again at every moment that may be the right one; the first answer other than `wait` is final.
 */
export function autoPlace(f: PlaceFacts, m: PlaceMoment): PlaceStep {
  if (decided(f)) {
    // decided once, in this window or in another one: never a second time
    return 'done';
  }
  if (isLocation(f.setting)) {
    // the user set a place: that one counts, and the setting's own listener moves the list
    return 'chosen';
  }
  if (fromBefore(f)) {
    return 'kept';
  }
  if (!m.canMove) {
    return 'unavailable';
  }
  if (!m.focused || !m.quiet) {
    return 'wait';
  }
  return 'move';
}

/**
 * Where the list sits, as the pages and the commands see it: the place the user set, else the
 * default. Where the list was left where it was on purpose (in its own tab in an editor that cannot
 * move it, or in the place an earlier build put it), that is the answer, not the default nobody applied.
 */
export function locationFor(f: PlaceFacts): ScriptLocation {
  if (isLocation(f.setting)) {
    return f.setting;
  }
  if (f.record === 'unavailable') {
    return 'panel';
  }
  if (isLocation(f.applied) && (f.record === 'kept' || !isRecord(f.record))) {
    return f.applied;
  }
  return DEFAULT_LOCATION;
}

/** The list is still to be put next to the terminal: no place is set and nothing is decided yet. */
export function placePending(f: PlaceFacts): boolean {
  return !decided(f) && !isLocation(f.setting) && !fromBefore(f);
}

// ---------------------------------------------------------------- carrying it out

/**
 * The moment that asks:
 * - `start`: a moment after start-up. Never a quiet one: it only settles what needs no move
 * - `terminal`: the extension itself has just shown a terminal in the panel (a connect, a script that runs or is typed):
 *   the Terminal tab is on screen with the cursor in it. Never what another program does with a terminal
 * - `list`: the user opened the list in its own tab
 * - `asked`: the user ran "Show Scripts Panel"
 */
export type PlaceTrigger = 'start' | 'terminal' | 'list' | 'asked';

/** What the wiring lends: the editor, behind names a test can stand in for. */
export interface PlaceHost {
  facts(): PlaceFacts;
  /** writes one value of the state the whole profile shares (globalState) */
  remember(key: string, value: unknown): PromiseLike<void>;
  /** the editor has the command that moves a view */
  canMove(): Promise<boolean>;
  /** this window has the focus */
  focused(): boolean;
  /** moves the list next to the terminal; throws in an editor that cannot */
  move(): Promise<void>;
  /** puts the cursor into the list */
  showList(): Promise<void>;
  /** the one message after the move; not waited for */
  tell(): void;
  log(line: string): void;
  /** the answer is final: no later moment has to ask again */
  settled(): void;
}

/**
 * Returns the function the moments call. It resolves to true when the list was moved just now.
 * Calls are answered one after the other, so a second moment sees what the first one decided.
 */
export function placer(host: PlaceHost): (trigger: PlaceTrigger) => Promise<boolean> {
  const once = async (trigger: PlaceTrigger): Promise<boolean> => {
    // the editor is only asked what it can do while that can still matter
    const able = placePending(host.facts()) && (await host.canMove());
    // read again after the wait: another window may have decided meanwhile
    const step = autoPlace(host.facts(), {
      canMove: able,
      // "Show Scripts Panel" was run in this window, whatever the editor says about the focus
      focused: trigger === 'asked' || host.focused(),
      quiet: trigger !== 'start',
    });
    if (step === 'wait') {
      return false;
    }
    host.settled();
    if (step === 'done') {
      return false;
    }
    if (step !== 'move') {
      await host.remember(AUTO_PLACE_KEY, step);
      return false;
    }
    // written down before the move: a second window that asks a moment later finds it
    await host.remember(AUTO_PLACE_KEY, 'moved');
    try {
      await host.move();
    } catch (e: any) {
      // nothing was moved, so nothing is said: the list stays in its own tab, and the pages show that
      host.log(`Scripts: the list could not be put next to the terminal: ${e?.message ?? e}`);
      await host.remember(AUTO_PLACE_KEY, 'unavailable');
      return false;
    }
    await host.remember(LOCATION_KEY, 'terminal');
    if (trigger !== 'terminal') {
      // the user was looking at the list, or asked for it: the cursor goes back to it
      await host.showList();
    }
    host.tell();
    return true;
  };
  let queue: Promise<boolean> = Promise.resolve(false);
  return trigger => {
    queue = queue.then(() => once(trigger)).catch((e: any) => {
      host.log(`Scripts: placing the list failed: ${e?.message ?? e}`);
      return false;
    });
    return queue;
  };
}

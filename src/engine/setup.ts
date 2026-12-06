import { Rng, appendGameLog } from 'digital-boardgame-framework';
import type { Color, GameState, PlayerState, ShipLocation } from './types.js';
import { PLANETS } from './planets.js';
import { MISSIONS } from './missions.js';
import { empire, SHIP_COUNT } from './empire.js';

/** v2: state.log migrated from prose string[] to structured GameLogEntry[]. */
export const SCHEMA_VERSION = 2;

/** In-state log cap (structured entries; seq stays monotonic across trims). */
export const LOG_CAP = 500;

/**
 * The single choke point for writing to the game log (log-format v2).
 * Stamps turn/phase/side and trims to LOG_CAP. `side` is the acting seat
 * (e.g. 'p1'), or null/omitted for neutral events. Kinds + payload shapes
 * are documented in docs/log-events.md.
 */
export function logEvent(
  state: GameState,
  kind: string,
  msg: string,
  payload?: unknown,
  side?: string | null,
): void {
  appendGameLog(
    state.log,
    { turn: state.turnNumber, phase: state.phase, side: side ?? null, kind, msg, payload },
    LOG_CAP,
  );
}

const COLORS: Color[] = ['blue', 'green', 'red', 'yellow', 'black'];

export interface SeatSpec {
  name: string;
  isRogue?: boolean;
}

export interface SetupOptions {
  seats: SeatSpec[]; // human/AI seats in seating order
  seed: number;
  /** Offer the per-activation follow prompt. Default true (local hotseat). Set
   *  false for async multiplayer, where it would be a per-die network round-trip. */
  followEnabled?: boolean;
  /** Solo mode against the Rogue Galaxy. When true, exactly one seat should be isRogue. */
  /** Solo difficulty (default 'beginner'). 'advanced' rerolls unusable Rogue dice once. */
  rogueDifficulty?: 'beginner' | 'advanced';
  /** Which Rogue Galaxy card to play against (default 'artemis'). */
  rogueCard?: import('./types.js').RogueCardId;
}

function initialShips(level: number): ShipLocation[] {
  const ships: ShipLocation[] = [];
  const unlocked = empire(level).ships;
  for (let i = 0; i < SHIP_COUNT; i++) {
    ships.push(i < unlocked ? { kind: 'galaxy' } : { kind: 'locked' });
  }
  return ships;
}

export function createInitialState(opts: SetupOptions): GameState {
  const rng = new Rng(opts.seed);
  const players: PlayerState[] = opts.seats.map((seat, i) => ({
    id: `p${i + 1}`,
    name: seat.name,
    color: COLORS[i % COLORS.length],
    isRogue: !!seat.isRogue,
    empireLevel: 1,
    energy: seat.isRogue ? 0 : 2,
    culture: seat.isRogue ? 0 : 1,
    ships: initialShips(1),
    colonized: [],
  }));

  // Deal secret missions to non-rogue players (solo play deals none).
  const soloMode = players.some((p) => p.isRogue);
  if (!soloMode) {
    const missionDeck = rng.shuffle(MISSIONS);
    // Rulebook setup step 8: deal two to each player; each keeps one and discards
    // the other. The choice is made through `chooseMission` before the first roll.
    players.forEach((p, i) => {
      p.missionOptions = [missionDeck[2 * i], missionDeck[2 * i + 1]];
    });
  }

  // Planet deck + center row.
  const deck = rng.shuffle(PLANETS.map((p) => p.id));
  const humanCount = players.filter((p) => !p.isRogue).length;
  const rowSize = soloMode ? 4 : humanCount + 2;
  const centerRow = deck.splice(0, rowSize);

  const order = players.map((p) => p.id);
  const active = order[0];

  const state: GameState = {
    schemaVersion: SCHEMA_VERSION,
    rngState: rng.serialize(),
    players,
    order,
    centerRow,
    deck,
    turn: {
      active,
      dice: [],
      freeRerollUsed: false,
      converterUsedThisTurn: false,
      oncePerTurn: [],
      lastActivationFollows: 0,
      pendingFollow: null,
      pendingChoice: null,
      pendingMoves: null,
    },
    phase: 'playing',
    endTriggeredBy: null,
    turnNumber: 1,
    log: [],
    winners: null,
    rogueId: players.find((p) => p.isRogue)?.id ?? null,
    rogueDifficulty: opts.rogueDifficulty ?? 'beginner',
    rogueCard: opts.rogueCard ?? 'artemis',
    followEnabled: opts.followEnabled ?? true,
  };

  // Roll the first player's dice — unless Secret Missions are still being chosen,
  // in which case the first roll happens once the last player has picked.
  if (!missionChooser(state)) rollForActive(state);
  return state;
}

/** The player who must pick their Secret Mission next (seating order), or null
 *  once everyone has chosen. Works on redacted views too. */
export function missionChooser(state: GameState): string | null {
  for (const id of state.order) {
    if (state.players.find((p) => p.id === id)?.missionOptions) return id;
  }
  return null;
}

/** Reconstruct the rng, run `fn`, persist the new rng state. */
export function withRng<T>(state: GameState, fn: (rng: Rng) => T): T {
  const rng = Rng.fromState(state.rngState);
  const out = fn(rng);
  state.rngState = rng.serialize();
  return out;
}

const FACES = ['move', 'energy', 'culture', 'diplomacy', 'economy', 'colony'] as const;

export function rollForActive(state: GameState): void {
  const player = state.players.find((p) => p.id === state.turn.active)!;
  // A pending die-loss (ZENDICA's Rogue Colony Action) drops dice from this roll.
  const count = Math.max(1, empire(player.empireLevel).dice - (player.diceMalus ?? 0));
  player.diceMalus = 0;
  withRng(state, (rng) => {
    state.turn.dice = Array.from({ length: count }, (_, id) => ({
      id,
      face: FACES[rng.int(6)],
      activated: false,
      inConverter: false,
    }));
  });
  logEvent(
    state,
    'dice.roll',
    `${player.name} rolled ${state.turn.dice.map((d) => d.face).join(', ')}`,
    { faces: state.turn.dice.map((d) => d.face), count },
    player.id,
  );
  state.turn.freeRerollUsed = false;
  state.turn.converterUsedThisTurn = false;
  state.turn.oncePerTurn = [];
  state.turn.lastActivationFollows = 0;
  state.turn.pendingFollow = null;
  state.turn.pendingChoice = null;
  state.turn.pendingMoves = null;
}

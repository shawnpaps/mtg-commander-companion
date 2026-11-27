/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin from "../admin.js";
import type * as cardCache from "../cardCache.js";
import type * as cardType from "../cardType.js";
import type * as cards from "../cards.js";
import type * as commanderVoice from "../commanderVoice.js";
import type * as decks from "../decks.js";
import type * as draft_access from "../draft/access.js";
import type * as draft_completion from "../draft/completion.js";
import type * as draft_engine from "../draft/engine.js";
import type * as draft_matches from "../draft/matches.js";
import type * as draft_pairings from "../draft/pairings.js";
import type * as draft_pods from "../draft/pods.js";
import type * as draft_prizes from "../draft/prizes.js";
import type * as draft_results from "../draft/results.js";
import type * as draft_rules from "../draft/rules.js";
import type * as draft_seating from "../draft/seating.js";
import type * as draft_standings from "../draft/standings.js";
import type * as draft_tournaments from "../draft/tournaments.js";
import type * as draft_types from "../draft/types.js";
import type * as games from "../games.js";
import type * as log from "../log.js";
import type * as players from "../players.js";
import type * as results from "../results.js";
import type * as scryfall from "../scryfall.js";
import type * as sessions from "../sessions.js";
import type * as undo from "../undo.js";
import type * as users from "../users.js";
import type * as voice_catalog from "../voice/catalog.js";
import type * as voice_commands from "../voice/commands.js";
import type * as voice_state from "../voice/state.js";
import type * as voice_types from "../voice/types.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  admin: typeof admin;
  cardCache: typeof cardCache;
  cardType: typeof cardType;
  cards: typeof cards;
  commanderVoice: typeof commanderVoice;
  decks: typeof decks;
  "draft/access": typeof draft_access;
  "draft/completion": typeof draft_completion;
  "draft/engine": typeof draft_engine;
  "draft/matches": typeof draft_matches;
  "draft/pairings": typeof draft_pairings;
  "draft/pods": typeof draft_pods;
  "draft/prizes": typeof draft_prizes;
  "draft/results": typeof draft_results;
  "draft/rules": typeof draft_rules;
  "draft/seating": typeof draft_seating;
  "draft/standings": typeof draft_standings;
  "draft/tournaments": typeof draft_tournaments;
  "draft/types": typeof draft_types;
  games: typeof games;
  log: typeof log;
  players: typeof players;
  results: typeof results;
  scryfall: typeof scryfall;
  sessions: typeof sessions;
  undo: typeof undo;
  users: typeof users;
  "voice/catalog": typeof voice_catalog;
  "voice/commands": typeof voice_commands;
  "voice/state": typeof voice_state;
  "voice/types": typeof voice_types;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};

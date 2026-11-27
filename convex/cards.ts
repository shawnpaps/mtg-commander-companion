import {
  mutation,
  internalMutation,
  query,
  type MutationCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import { ConvexError, v } from "convex/values";
import { zoneValidator } from "./schema";
import { patchTrackedCard, writeLog, type InversePatch } from "./undo";
import type { Doc, Id } from "./_generated/dataModel";
import { normalizeName } from "./voice/commands";
import { isInstantOrSorcery } from "./cardType";

const counterValidator = v.array(
  v.object({ type: v.string(), count: v.number() }),
);

/** Pull the best available art for a cached Scryfall record. */
function pickImage(imageUris: unknown): string | undefined {
  if (!imageUris || typeof imageUris !== "object") return undefined;
  const uris = imageUris as Record<string, string>;
  return uris.normal ?? uris.large ?? uris.small ?? uris.png ?? undefined;
}

type CardFacts = { name: string; imageUrl?: string; typeLine?: string };

/**
 * Resolve display data for a Scryfall id from the cache. Returns placeholders on
 * a miss — the caller schedules a backfill rather than blocking the game on it.
 */
async function factsFor(
  ctx: { db: MutationCtx["db"] },
  scryfallId: string,
): Promise<{ facts: CardFacts; cached: boolean }> {
  const row = await ctx.db
    .query("cardCache")
    .withIndex("by_scryfall", (q) => q.eq("scryfallId", scryfallId))
    .unique();

  if (!row) return { facts: { name: "Unknown Card" }, cached: false };

  const oracle = (row.oracleData ?? {}) as {
    type_line?: string;
    card_faces?: Array<{ type_line?: string }>;
  };
  return {
    facts: {
      name: row.name,
      imageUrl: pickImage(row.imageUris),
      typeLine: oracle.type_line ?? oracle.card_faces?.[0]?.type_line,
    },
    cached: true,
  };
}

export function sameTrackedCard(card: Doc<"cards">, scryfallId: string, name: string) {
  return card.scryfallId === scryfallId ||
    (name !== "Unknown Card" && normalizeName(card.name) === normalizeName(name));
}

export function isSelectedCommander(
  card: Doc<"cards"> | null,
  player: Doc<"players">,
): card is Doc<"cards"> {
  return !!card && card._id === player.commanderCardId &&
    card.gameId === player.gameId && card.ownerId === player._id;
}

/** Record one tracked result for the manual picker or the verified voice flow. */
export async function recordCard(
  ctx: MutationCtx,
  args: {
    gameId: Id<"games">;
    playerId: Id<"players">;
    scryfallId: string;
    facts: CardFacts;
    destination: "battlefield" | "graveyard";
    source?: Doc<"cards">;
  },
) {
  const { gameId, playerId, scryfallId, facts, destination, source } = args;
  const siblings = await ctx.db
    .query("cards")
    .withIndex("by_game_controller", (q) =>
      q.eq("gameId", gameId).eq("controllerId", playerId),
    )
    .collect();
  const position = siblings.filter((card) => card.zone === destination).length;

  let cardId: Id<"cards">;
  let inverse: InversePatch;
  if (source) {
    cardId = source._id;
    await patchTrackedCard(ctx, source, {
      ...(source.name === "Unknown Card" ? facts : {}),
      zone: destination, position, tapped: false,
    });
    inverse = {
      kind: "patchCard",
      cardId,
      patch: { zone: source.zone, position: source.position, tapped: source.tapped },
    };
  } else {
    cardId = await ctx.db.insert("cards", {
      gameId,
      ownerId: playerId,
      controllerId: playerId,
      scryfallId,
      ...facts,
      zone: destination,
      tapped: false,
      flipped: false,
      counters: [],
      position,
    });
    inverse = { kind: "deleteCard", cardId };
  }

  const name = source && source.name !== "Unknown Card" ? source.name : facts.name;
  const logId = await writeLog(ctx, {
    gameId,
    actorId: playerId,
    action: "card.cast",
    payload: { cardId, name, to: destination },
    inverse,
  });
  return { cardId, logId, name, destination };
}

/** Keep the existing manual cast entry point, including lazy cache backfill. */
export const castCard = mutation({
  args: {
    gameId: v.id("games"),
    playerId: v.id("players"),
    scryfallId: v.string(),
    resolvedToGraveyard: v.optional(v.boolean()),
  },
  handler: async (ctx, { gameId, playerId, scryfallId, resolvedToGraveyard }) => {
    const { facts, cached } = await factsFor(ctx, scryfallId);
    const [game, player] = await Promise.all([ctx.db.get(gameId), ctx.db.get(playerId)]);
    if (game?.format === "commander" && isInstantOrSorcery(facts.typeLine) && !resolvedToGraveyard) {
      throw new ConvexError("Confirm that the spell resolved to your graveyard.");
    }
    if (resolvedToGraveyard && !isInstantOrSorcery(facts.typeLine)) {
      throw new ConvexError("Only a confirmed instant or sorcery can be recorded directly in the graveyard.");
    }
    const commander = player?.commanderCardId ? await ctx.db.get(player.commanderCardId) : null;
    const source = player?.gameId === gameId && isSelectedCommander(commander, player) &&
      commander.controllerId === playerId && commander.zone === "command" &&
      sameTrackedCard(commander, scryfallId, facts.name) ? commander : undefined;
    if (game?.format === "commander" && !source && !facts.typeLine) {
      throw new ConvexError("The card type is unavailable. Look up the card and try again.");
    }
    const { cardId } = await recordCard(ctx, {
      gameId, playerId, scryfallId, facts, source,
      destination: resolvedToGraveyard && !source ? "graveyard" : "battlefield",
    });

    if (!cached && !source) {
      await ctx.scheduler.runAfter(0, internal.scryfall.backfillCard, { scryfallId, cardId });
    }
    return cardId;
  },
});

/**
 * Assign this player's commander. The commander lives as a real card in the
 * command zone so it can be cast, tapped and moved like anything else; the
 * player row just keeps a pointer to it. Re-assigning replaces the previous
 * commander card outright.
 */
export const setCommander = mutation({
  args: {
    gameId: v.id("games"),
    playerId: v.id("players"),
    scryfallId: v.string(),
  },
  handler: async (ctx, { gameId, playerId, scryfallId }) => {
    const player = await ctx.db.get(playerId);
    if (!player) throw new Error("Player not found");

    if (player.commanderCardId) {
      const previous = await ctx.db.get(player.commanderCardId);
      if (previous) await ctx.db.delete(player.commanderCardId);
    }

    const { facts, cached } = await factsFor(ctx, scryfallId);

    const cardId = await ctx.db.insert("cards", {
      gameId,
      ownerId: playerId,
      controllerId: playerId,
      scryfallId,
      name: facts.name,
      imageUrl: facts.imageUrl,
      typeLine: facts.typeLine,
      zone: "command",
      tapped: false,
      flipped: false,
      counters: [],
      position: 0,
    });
    await ctx.db.patch(playerId, { commanderCardId: cardId });

    if (!cached) {
      await ctx.scheduler.runAfter(0, internal.scryfall.backfillCard, {
        scryfallId,
        cardId,
      });
    }

    await writeLog(ctx, {
      gameId,
      actorId: playerId,
      action: "commander.set",
      payload: { cardId, name: facts.name },
      // Undoing a commander choice would strand the pointer; pick again instead.
      inverse: null,
    });

    return cardId;
  },
});

export const moveCard = mutation({
  args: { cardId: v.id("cards"), zone: zoneValidator },
  handler: async (ctx, { cardId, zone }) => {
    const card = await ctx.db.get(cardId);
    if (!card) throw new Error("Card not found");

    const destination = await ctx.db
      .query("cards")
      .withIndex("by_game_controller", (q) =>
        q.eq("gameId", card.gameId).eq("controllerId", card.controllerId),
      )
      .collect();
    const position = destination.filter((c) => c.zone === zone).length;

    await patchTrackedCard(ctx, card, {
      zone,
      position,
      // Leaving the battlefield resets board-only state.
      ...(zone === "battlefield" ? {} : { tapped: false }),
    });

    await writeLog(ctx, {
      gameId: card.gameId,
      actorId: card.controllerId,
      action: "card.moved",
      payload: { cardId, name: card.name, from: card.zone, to: zone },
      inverse: {
        kind: "patchCard",
        cardId,
        patch: {
          zone: card.zone,
          position: card.position,
          tapped: card.tapped,
        },
      },
    });
  },
});

export const toggleTap = mutation({
  args: { cardId: v.id("cards") },
  handler: async (ctx, { cardId }) => {
    const card = await ctx.db.get(cardId);
    if (!card) throw new Error("Card not found");

    await patchTrackedCard(ctx, card, { tapped: !card.tapped });
    await writeLog(ctx, {
      gameId: card.gameId,
      actorId: card.controllerId,
      action: card.tapped ? "card.untapped" : "card.tapped",
      payload: { cardId, name: card.name },
      inverse: { kind: "patchCard", cardId, patch: { tapped: card.tapped } },
    });
  },
});

export const toggleFlip = mutation({
  args: { cardId: v.id("cards") },
  handler: async (ctx, { cardId }) => {
    const card = await ctx.db.get(cardId);
    if (!card) throw new Error("Card not found");

    await patchTrackedCard(ctx, card, { flipped: !card.flipped });
    await writeLog(ctx, {
      gameId: card.gameId,
      actorId: card.controllerId,
      action: "card.flipped",
      payload: { cardId, name: card.name },
      inverse: { kind: "patchCard", cardId, patch: { flipped: card.flipped } },
    });
  },
});

/** Mind Control and friends: control moves, ownership does not. */
export const setController = mutation({
  args: { cardId: v.id("cards"), controllerId: v.id("players") },
  handler: async (ctx, { cardId, controllerId }) => {
    const card = await ctx.db.get(cardId);
    if (!card) throw new Error("Card not found");

    await patchTrackedCard(ctx, card, { controllerId });
    await writeLog(ctx, {
      gameId: card.gameId,
      actorId: controllerId,
      action: "card.controlChanged",
      payload: { cardId, name: card.name, from: card.controllerId, to: controllerId },
      inverse: {
        kind: "patchCard",
        cardId,
        patch: { controllerId: card.controllerId },
      },
    });
  },
});

export const updateCounters = mutation({
  args: { cardId: v.id("cards"), counters: counterValidator },
  handler: async (ctx, { cardId, counters }) => {
    const card = await ctx.db.get(cardId);
    if (!card) throw new Error("Card not found");

    const cleaned = counters.filter((c) => c.count !== 0);
    await patchTrackedCard(ctx, card, { counters: cleaned });
    await writeLog(ctx, {
      gameId: card.gameId,
      actorId: card.controllerId,
      action: "card.counters",
      payload: { cardId, name: card.name, counters: cleaned },
      inverse: {
        kind: "patchCard",
        cardId,
        patch: { counters: card.counters },
      },
    });
  },
});

/**
 * Remove a card from the game entirely — the escape hatch for casting the wrong
 * card. Distinct from moveCard: this takes the card off the table rather than
 * sending it to a zone.
 *
 * Undoable: the inverse carries the card's fields so it can be re-inserted. The
 * restored card gets a new id, so any older log entry whose inverse referenced
 * the old id is a no-op on undo, which applyInverse already tolerates.
 */
export const removeCard = mutation({
  args: { cardId: v.id("cards") },
  handler: async (ctx, { cardId }) => {
    const card = await ctx.db.get(cardId);
    if (!card) throw new Error("Card not found");

    // Dropping a commander would leave players.commanderCardId dangling.
    const owner = await ctx.db.get(card.ownerId);
    const wasCommander = owner?.commanderCardId === cardId;
    if (wasCommander) {
      await ctx.db.patch(card.ownerId, { commanderCardId: undefined });
    }

    const { _id, _creationTime, ...fields } = card;
    await ctx.db.delete(cardId);

    await writeLog(ctx, {
      gameId: card.gameId,
      actorId: card.controllerId,
      action: "card.removed",
      payload: { name: card.name, zone: card.zone },
      inverse: {
        kind: "restoreCard",
        card: fields,
        commanderOf: wasCommander ? card.ownerId : undefined,
      },
    });
  },
});

/** Fills in name/art/type once a lazy Scryfall fetch resolves. */
export const applyCardData = internalMutation({
  args: {
    cardId: v.id("cards"),
    name: v.string(),
    imageUrl: v.optional(v.string()),
    typeLine: v.optional(v.string()),
  },
  handler: async (ctx, { cardId, name, imageUrl, typeLine }) => {
    const card = await ctx.db.get(cardId);
    if (!card) return;
    await patchTrackedCard(ctx, card, { name, imageUrl, typeLine });
  },
});

export const getPlayerBoard = query({
  args: { gameId: v.id("games"), controllerId: v.id("players") },
  handler: async (ctx, { gameId, controllerId }) => {
    const cards = await ctx.db
      .query("cards")
      .withIndex("by_game_controller", (q) =>
        q.eq("gameId", gameId).eq("controllerId", controllerId),
      )
      .collect();
    return cards.sort((a, b) => a.position - b.position);
  },
});

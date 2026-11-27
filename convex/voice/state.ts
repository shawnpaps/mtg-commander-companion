import { ConvexError, v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation, internalQuery, mutation, type QueryCtx } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { isSelectedCommander, recordCard, sameTrackedCard } from "../cards";
import { applyInverse, type InversePatch } from "../undo";
import { currentUserId } from "../users";
import { voiceKeyterms } from "./commands";
import { voiceCandidate, voiceCredentials, type VoiceCandidate, type VoiceChoice, type VoicePrompt, type VoiceReceipt } from "./types";

const credentialsValidator = v.object(voiceCredentials);
type Credentials = Infer<typeof credentialsValidator>;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const recordingWindowMs = 40_000;
const commandLifetimeMs = 120_000;

async function requireSeat(ctx: QueryCtx, args: Credentials) {
  const player = await ctx.db.get(args.playerId);
  if (!player || player.gameId !== args.gameId || args.sessionToken.length > 128) {
    throw new ConvexError("Open your own seat to use voice casting.");
  }
  // Account attribution on a seat is a snapshot. The current device proves
  // ownership the same way for both signed-in players and guests.
  const session = await ctx.db.get(player.sessionId);
  if (!session || !args.sessionToken || session.token !== args.sessionToken) {
    throw new ConvexError("Open your own seat to use voice casting.");
  }
  const game = await ctx.db.get(args.gameId);
  if (!game || game.format !== "commander") throw new ConvexError("Commander game not found.");
  return { player, game };
}

function requireTurn(
  game: Doc<"games">,
  player: Doc<"players">,
  turnNumber: number,
  turnPlayerId: Doc<"games">["turnPlayerId"],
  offTurn: boolean,
) {
  if (game.status !== "active") throw new ConvexError("This Commander game is no longer active.");
  if (!turnPlayerId || game.turnNumber !== turnNumber || game.turnPlayerId !== turnPlayerId) {
    throw new ConvexError("The turn changed. Tap the microphone to try again.");
  }
  if (offTurn !== (turnPlayerId !== player._id)) {
    throw new ConvexError("Use Respond out of turn to record on another player's turn.");
  }
}

function commandFor(ctx: QueryCtx, args: Credentials) {
  return ctx.db.query("commanderVoiceCommands")
    .withIndex("by_player_command", (q) => q.eq("playerId", args.playerId).eq("commandId", args.commandId))
    .unique();
}

async function commandContext(ctx: QueryCtx, args: Credentials) {
  const { player, game } = await requireSeat(ctx, args);
  const command = await commandFor(ctx, args);
  if (!command || command.gameId !== game._id || command.sessionId !== player.sessionId) {
    throw new ConvexError("This voice recording expired. Tap the microphone to try again.");
  }
  return { player, game, command };
}

function requireCurrentCommand(
  context: Awaited<ReturnType<typeof commandContext>>,
  windowMs = commandLifetimeMs,
) {
  const { game, player, command } = context;
  requireTurn(game, player, command.turnNumber, command.turnPlayerId, command.offTurn);
  if (command.stage === "cancelled" || Date.now() - command.issuedAt >= windowMs) {
    throw new ConvexError("This voice recording expired. Tap the microphone to try again.");
  }
}

async function selectedCommander(ctx: QueryCtx, player: Doc<"players">) {
  const card = player.commanderCardId ? await ctx.db.get(player.commanderCardId) : null;
  return isSelectedCommander(card, player) ? card : null;
}

async function privateDeck(ctx: QueryCtx, player: Doc<"players">) {
  const userId = await currentUserId(ctx);
  if (!userId || !player.deckId) return null;
  const deck = await ctx.db.get(player.deckId);
  return deck?.userId === userId ? deck : null;
}

export const reserveToken = internalMutation({
  args: {
    ...voiceCredentials,
    turnNumber: v.number(),
    turnPlayerId: v.id("players"),
    offTurn: v.boolean(),
  },
  handler: async (ctx, args) => {
    const { player, game } = await requireSeat(ctx, args);
    requireTurn(game, player, args.turnNumber, args.turnPlayerId, args.offTurn);
    if (!uuid.test(args.commandId) || await commandFor(ctx, args)) {
      throw new ConvexError("Tap the microphone to start a new recording.");
    }

    const now = Date.now();
    const since = now - 60_000;
    const [device, table, all] = await Promise.all([
      ctx.db.query("commanderVoiceCommands")
        .withIndex("by_device_issued", (q) => q.eq("sessionId", player.sessionId).gt("issuedAt", since))
        .take(8),
      ctx.db.query("commanderVoiceCommands")
        .withIndex("by_game_issued", (q) => q.eq("gameId", game._id).gt("issuedAt", since))
        .take(24),
      ctx.db.query("commanderVoiceCommands")
        .withIndex("by_issued", (q) => q.gt("issuedAt", since))
        .take(100),
    ]);
    if (device.length >= 8 || table.length >= 24 || all.length >= 100) {
      throw new ConvexError("Voice casting is busy. Wait a moment or use card search.");
    }

    const id = await ctx.db.insert("commanderVoiceCommands", {
      commandId: args.commandId,
      gameId: game._id,
      playerId: player._id,
      sessionId: player.sessionId,
      turnNumber: args.turnNumber,
      turnPlayerId: args.turnPlayerId,
      offTurn: args.offTurn,
      issuedAt: now,
      stage: "recording",
    });
    await ctx.scheduler.runAfter(commandLifetimeMs, internal.voice.state.expireCommand, { id });

    const [commander, deck] = await Promise.all([selectedCommander(ctx, player), privateDeck(ctx, player)]);
    return voiceKeyterms([
      ...(commander && commander.name !== "Unknown Card" ? [commander.name] : []),
      ...(deck?.commanderName ? [deck.commanderName] : []),
      ...(deck?.cards ?? []).map((card) => card.name),
    ]);
  },
});

export const expireCommand = internalMutation({
  args: { id: v.id("commanderVoiceCommands") },
  handler: async (ctx, { id }) => {
    const command = await ctx.db.get(id);
    if (command && command.stage !== "completed") await ctx.db.delete(id);
  },
});

export const checkTokenContext = internalQuery({
  args: voiceCredentials,
  handler: async (ctx, args) => {
    const context = await commandContext(ctx, args);
    requireCurrentCommand(context, recordingWindowMs);
    if (context.command.stage !== "recording") throw new ConvexError("This recording has ended.");
  },
});

export const beginResolution = internalMutation({
  args: voiceCredentials,
  handler: async (ctx, args) => {
    const context = await commandContext(ctx, args);
    const { command, player } = context;
    if (command.stage === "completed" && command.receipt) {
      return { kind: "success" as const, receipt: command.receipt };
    }
    requireCurrentCommand(context, command.stage === "ready" ? commandLifetimeMs : recordingWindowMs);
    if (command.stage === "ready") {
      return { kind: "ready" as const, prompt: await promptFor(ctx, player, command.candidates ?? [], !!command.automatic) };
    }
    if (command.stage !== "recording") throw new ConvexError("This recording is already being processed.");
    await ctx.db.patch(command._id, { stage: "resolving" });
    const [commander, deck] = await Promise.all([selectedCommander(ctx, player), privateDeck(ctx, player)]);
    return { kind: "resolve" as const, commander, deck: (deck?.cards ?? []).map(({ name, scryfallId }) => ({ name, scryfallId })) };
  },
});

async function sourcesFor(ctx: QueryCtx, player: Doc<"players">, card: VoiceCandidate) {
  const commander = await selectedCommander(ctx, player);
  if (card.commanderCardId && commander?._id !== card.commanderCardId) {
    throw new ConvexError("Your selected commander changed. Start a new recording.");
  }

  const isCommander = commander && (card.commanderCardId || sameTrackedCard(commander, card.scryfallId, card.name));
  if (isCommander && commander.zone === "command" && commander.controllerId === player._id &&
      card.destination === "battlefield" && !card.confirmFace) {
    return { commander, sources: [] };
  }
  if (card.commanderCardId) {
    throw new ConvexError("Your commander is outside your command zone. Use its card controls to move it.");
  }

  const tracked = await ctx.db.query("cards").withIndex("by_game", (q) => q.eq("gameId", player.gameId)).collect();
  const sources = tracked
    .filter((source) => (source.ownerId === player._id || source.controllerId === player._id) &&
      sameTrackedCard(source, card.scryfallId, card.name))
    .map((source) => ({
      id: source._id,
      zone: source.zone,
      revision: source.revision ?? 0,
      movable: source.ownerId === player._id && source.controllerId === player._id &&
        source.zone !== card.destination && !["command", "battlefield", "library"].includes(source.zone) &&
        !card.confirmFace,
    }));
  return { commander: null, sources };
}

async function promptFor(
  ctx: QueryCtx,
  player: Doc<"players">,
  candidates: VoiceCandidate[],
  automatic: boolean,
): Promise<VoicePrompt> {
  const choices: VoiceChoice[] = await Promise.all(candidates.map(async (card) => ({
    card, sources: (await sourcesFor(ctx, player, card)).sources,
  })));
  const first = choices[0];
  return {
    kind: "choices",
    choices,
    automatic: automatic && choices.length === 1 && first.sources.length === 0 &&
      first.card.destination === "battlefield" && !first.card.confirmFace,
  };
}

export const saveChoices = internalMutation({
  args: { ...voiceCredentials, candidates: v.array(voiceCandidate), automatic: v.boolean() },
  handler: async (ctx, args) => {
    const context = await commandContext(ctx, args);
    requireCurrentCommand(context, recordingWindowMs);
    const { command, player } = context;
    if (command.stage !== "resolving") throw new ConvexError("This recording has ended.");
    const prompt = await promptFor(ctx, player, args.candidates, args.automatic);
    await ctx.db.patch(command._id, {
      stage: "ready", candidates: args.candidates, automatic: args.automatic,
    });
    return prompt;
  },
});

export const cancel = mutation({
  args: voiceCredentials,
  handler: async (ctx, args) => {
    const { player } = await requireSeat(ctx, args);
    const command = await commandFor(ctx, args);
    if (command && command.sessionId === player.sessionId && command.stage !== "completed") {
      await ctx.db.patch(command._id, { stage: "cancelled", candidates: undefined, automatic: undefined });
    }
  },
});

export const record = mutation({
  args: {
    ...voiceCredentials,
    scryfallId: v.string(),
    selection: v.union(v.literal("automatic"), v.literal("new"), v.literal("tracked")),
    source: v.optional(v.object({ id: v.id("cards"), revision: v.number() })),
  },
  handler: async (ctx, args): Promise<{ kind: "success"; receipt: VoiceReceipt } | VoicePrompt> => {
    const context = await commandContext(ctx, args);
    const { command, player, game } = context;
    if (command.stage === "completed" && command.receipt) return { kind: "success", receipt: command.receipt };
    requireCurrentCommand(context);

    const candidates = command.candidates ?? [];
    const card = candidates.find((candidate) => candidate.scryfallId === args.scryfallId);
    if (command.stage !== "ready" || !card) throw new ConvexError("Choose a resolved card to continue.");

    if (args.selection === "automatic") {
      const prompt = await promptFor(ctx, player, candidates, !!command.automatic);
      if (!prompt.automatic) return prompt;
    }
    const { commander, sources } = await sourcesFor(ctx, player, card);
    let source = commander ?? undefined;
    if (args.selection === "tracked") {
      const selected = args.source;
      const match = sources.find(({ id, movable, revision }) => movable && id === selected?.id && revision === selected.revision);
      if (!match || source) throw new ConvexError("That card moved or changed. Start a new recording.");
      source = await ctx.db.get(match.id) ?? undefined;
      if (!source) throw new ConvexError("That card is no longer tracked.");
    }

    const receipt = await recordCard(ctx, {
      gameId: game._id,
      playerId: player._id,
      scryfallId: card.scryfallId,
      facts: { name: card.name, imageUrl: card.imageUrl, typeLine: card.typeLine },
      destination: card.destination,
      source,
    });
    await ctx.db.patch(command._id, {
      stage: "completed",
      cardRevision: source ? (source.revision ?? 0) + 1 : 0,
      receipt,
      candidates: undefined,
      automatic: undefined,
    });
    return { kind: "success", receipt };
  },
});

export const undo = mutation({
  args: voiceCredentials,
  handler: async (ctx, args) => {
    const { player, game, command } = await commandContext(ctx, args);
    const receipt = command.receipt;
    if (game.status !== "active" || command.stage !== "completed" || !receipt) {
      throw new ConvexError("This play can no longer be undone.");
    }
    const [entry, card] = await Promise.all([ctx.db.get(receipt.logId), ctx.db.get(receipt.cardId)]);
    if (!entry || entry.gameId !== game._id || entry.actorId !== player._id || entry.undone) {
      throw new ConvexError("This play has already been undone or is no longer available.");
    }
    if (!card || card.gameId !== game._id || (card.revision ?? 0) !== command.cardRevision) {
      throw new ConvexError("This card changed after the play. Use its board controls to adjust it.");
    }
    if (!await applyInverse(ctx, (entry.inverse ?? null) as InversePatch)) {
      throw new ConvexError("This play can no longer be undone.");
    }
    await ctx.db.patch(entry._id, { undone: true });
  },
});

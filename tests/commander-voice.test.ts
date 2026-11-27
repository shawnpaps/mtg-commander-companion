import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { RealtimeEvents, type RealtimeConnection } from "@elevenlabs/client";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { matchDeck, parseCommand, voiceKeyterms } from "../convex/voice/commands";
import type { VoiceResult } from "../convex/voice/types";
import { openScribeRecording } from "../src/lib/scribeRecording";

function unexpectedFetch(): never {
  throw new Error("Unexpected network request in voice tests");
}

globalThis.fetch = unexpectedFetch;

function mockFetch(test: TestContext, callback: (url: string, options: RequestInit) => Promise<Response>) {
  globalThis.fetch = (input, init) => callback(String(input), init ?? {});
  test.after(() => { globalThis.fetch = unexpectedFetch; });
}

const setTimer = globalThis.setTimeout;
// Expiry jobs are background work. Keep the mock scheduler from holding the
// test process open for their full lifetime.
globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
  const timer = setTimer(callback, delay, ...args);
  if (typeof delay === "number" && delay > 100_000) timer.unref();
  return timer;
}) as typeof setTimeout;

const modules = {
  "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
  "../convex/cards.ts": () => import("../convex/cards"),
  "../convex/games.ts": () => import("../convex/games"),
  "../convex/players.ts": () => import("../convex/players"),
  "../convex/sessions.ts": () => import("../convex/sessions"),
  "../convex/commanderVoice.ts": () => import("../convex/commanderVoice"),
  "../convex/voice/catalog.ts": () => import("../convex/voice/catalog"),
  "../convex/voice/state.ts": () => import("../convex/voice/state"),
};
const ring = { id: "0ce6ae59-9427-4f53-9a1e-e4d4ab2c49c8", name: "Sol Ring", type_line: "Artifact" };
const tower = { id: "ba17c25c-fdb7-4ec5-b5d6-d1c6788deb54", name: "Command Tower", type_line: "Land" };
const commander = { id: "8f0dbb9b-ac2b-4158-8dc7-59f94bdbeb14", name: "Sheoldred, the Apocalypse", type_line: "Legendary Creature — Phyrexian Praetor" };
const swords = { id: "500caeb8-5c3d-47a0-99a5-2533867dfe22", name: "Swords to Plowshares", type_line: "Instant" };
const split = {
  id: "81546dc6-eff8-4f3a-8658-fca2104de164",
  name: "Bala Ged Recovery // Bala Ged Sanctuary",
  layout: "modal_dfc",
  card_faces: [{ name: "Bala Ged Recovery", type_line: "Sorcery" }, { name: "Bala Ged Sanctuary", type_line: "Land" }],
};
const images = { normal: "https://cards.scryfall.io/example.jpg" };

test("parses direct commands, a commander alias, and bounded payment phrases", () => {
  assert.deepEqual(parseCommand("Cast Sol Ring."), { intent: "cast", name: "Sol Ring", payment: undefined });
  assert.deepEqual(parseCommand("Play Command Tower!"), { intent: "play", name: "Command Tower", payment: undefined });
  assert.deepEqual(parseCommand("I’m paying two black and three to cast Sheoldred."), {
    intent: "cast", name: "Sheoldred", payment: "two black and three",
  });
  assert.deepEqual(parseCommand("Please, cast my commander."), {
    intent: "commander", name: "my commander", payment: undefined,
  });
  assert.equal(parseCommand("Cast Sword of Fire and Ice")?.name, "Sword of Fire and Ice");
});

test("rejects questions, conversation, negation, hypotheticals and multiple commands", () => {
  for (const phrase of [
    "", "cast", "cast …", "Should I cast Sol Ring?", "Cast Sol Ring?", "Don't cast Sol Ring",
    "If I cast Sol Ring", "I was thinking about casting Sol Ring.", "I cast Sol Ring",
    "Cast Sol Ring, then play Command Tower", "Cast Sol Ring. Play Command Tower.",
    "Cast Sol Ring. Pass.", "Tap Sol Ring", "Cast Sol Ring if I have mana",
    "I'm not paying two to cast Sol Ring", "Play my commander.",
  ]) {
    assert.equal(parseCommand(phrase), null, phrase);
  }
});

test("resolves normalized names, deduplicates printings and distinguishes fuzzy ties", () => {
  const cards = [
    { name: "Urza’s Saga", scryfallId: "printing-1" },
    { name: "Urza's Saga", scryfallId: "printing-2" },
    { name: ring.name, scryfallId: "ring" },
    { name: split.name, scryfallId: "split" },
  ];
  assert.deepEqual(matchDeck("URZAS   SAGA", cards), { choices: [cards[0]], automatic: true });
  assert.deepEqual(matchDeck("Sol Rng", cards), { choices: [cards[2]], automatic: true });
  assert.deepEqual(matchDeck("Bala Ged Sanctuary", cards), { choices: [cards[3]], automatic: true });
  assert.deepEqual(matchDeck("Mox Ruby", cards), { choices: [], automatic: false });
  const similar = [{ name: "Sun Ring" }, { name: "Sol Ring" }];
  assert.equal(matchDeck("Sul Ring", similar).automatic, false);
  assert.equal(matchDeck("Sul Ring", similar).choices.length, 2);
  assert.equal(matchDeck("Sheoldred", [commander]).automatic, false);
  assert.equal(matchDeck("Sheoldred", [commander]).choices.length, 1);
  assert.equal(voiceKeyterms(Array.from({ length: 70 }, (_, index) => `Term ${index}`)).length, 50);
  assert.ok(voiceKeyterms(Array.from({ length: 70 }, (_, index) => `Term ${index}${"x".repeat(25)}`))
    .join("").length <= 1000);
});

test("uses one committed utterance, ignores partials and closes on completion or cancel", () => {
  const listeners = new Map<string, (data: never) => void>();
  let closes = 0;
  const connect = () => ({
    on: (event: string, callback: (data: never) => void) => listeners.set(event, callback),
    close: () => { closes++; },
  }) as unknown as RealtimeConnection;
  const emit = (event: RealtimeEvents, data = {}) => listeners.get(event)?.(data as never);
  const seen: string[] = [];
  const callbacks = {
    ready: () => seen.push("ready"),
    partial: (text: string) => seen.push(`partial: ${text}`),
    committed: (text: string) => seen.push(`final: ${text}`),
    failed: (message: string) => seen.push(message),
  };
  const config = { token: "mock", modelId: "scribe_v3_live", keyterms: [ring.name], zeroRetention: false };
  openScribeRecording(config, callbacks, connect);
  emit(RealtimeEvents.SESSION_STARTED);
  emit(RealtimeEvents.AUDIO_STARTED);
  emit(RealtimeEvents.SESSION_STARTED);
  emit(RealtimeEvents.PARTIAL_TRANSCRIPT, { text: "Cast Sol" });
  emit(RealtimeEvents.COMMITTED_TRANSCRIPT, { text: "" });
  emit(RealtimeEvents.COMMITTED_TRANSCRIPT, { text: "Cast Sol Ring." });
  emit(RealtimeEvents.COMMITTED_TRANSCRIPT, { text: "Cast Sol Ring." });
  emit(RealtimeEvents.CLOSE);
  assert.deepEqual(seen, ["ready", "partial: Cast Sol", "final: Cast Sol Ring."]);
  assert.equal(closes, 1);

  openScribeRecording(config, callbacks, connect).close();
  emit(RealtimeEvents.COMMITTED_TRANSCRIPT, { text: "Play Command Tower." });
  assert.equal(seen.length, 3);
  assert.equal(closes, 2);

  openScribeRecording(config, callbacks, connect);
  emit(RealtimeEvents.ERROR, { message_type: "error", error: "Permission denied" });
  assert.match(seen.at(-1) ?? "", /Allow microphone access/);
  assert.equal(closes, 3);
});

async function fixture() {
  const t = convexTest(schema, modules);
  const devices = ["one", "two"].map((name) => ({ token: crypto.randomUUID(), name }));
  const sessionOne = await t.mutation(api.sessions.getOrCreateSession, devices[0]);
  const sessionTwo = await t.mutation(api.sessions.getOrCreateSession, devices[1]);
  const game = await t.mutation(api.games.createGame, {
    sessionId: sessionOne.sessionId, format: "commander", playerCount: 2,
  });
  const first = await t.mutation(api.games.joinGame, {
    code: game.code, sessionId: sessionOne.sessionId, name: devices[0].name,
  });
  const second = await t.mutation(api.games.joinGame, {
    code: game.code, sessionId: sessionTwo.sessionId, name: devices[1].name,
  });
  await t.mutation(api.games.startGame, { gameId: game.gameId });
  await t.run(async (ctx) => {
    for (const card of [ring, tower, commander, swords, split]) {
      await ctx.db.insert("cardCache", {
        scryfallId: card.id, name: card.name, oracleData: card, imageUris: images, updatedAt: Date.now(),
      });
    }
  });
  const credentials = (which = 0) => ({
    gameId: game.gameId, playerId: which ? second.playerId : first.playerId,
    sessionToken: devices[which].token, commandId: crypto.randomUUID(),
  });
  const board = async () => (await t.query(api.games.getGame, { code: game.code }))!;
  const reserve = async (which = 0) => {
    const token = credentials(which);
    const { game: current } = await board();
    await t.mutation(internal.voice.state.reserveToken, {
      ...token,
      turnNumber: current.turnNumber,
      turnPlayerId: current.turnPlayerId!,
      offTurn: current.turnPlayerId !== token.playerId,
    });
    return token;
  };
  return { t, game, first, second, credentials, reserve, board };
}

function requireChoices(result: VoiceResult) {
  assert.equal(result.kind, "choices");
  if (result.kind !== "choices") throw new Error("Expected choices");
  return result;
}

const recordArgs = (credentials: ReturnType<Awaited<ReturnType<typeof fixture>>["credentials"]>, scryfallId: string) =>
  ({ ...credentials, scryfallId, selection: "automatic" as const });

test("token issuance verifies seat and guest secret, caps provider duration, and gates deck vocabulary", async (test) => {
  const { t, first, second, credentials } = await fixture();
  await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", { clerkUserId: "owner", createdAt: 0, lastSeen: 0 });
    const deckId = await ctx.db.insert("decks", {
      userId, name: "Private list", source: "manual", createdAt: 0, updatedAt: 0,
      cards: [{ quantity: 1, name: commander.name, scryfallId: commander.id }],
    });
    await ctx.db.patch(first.playerId, { userId, deckId });
  });
  const deckOwner = t.withIdentity({ subject: "owner" });
  mockFetch(test, async (url: string, options: RequestInit) => {
    assert.equal(url, "https://api.elevenlabs.io/v1/single-use-token/realtime_scribe?max_session_duration_seconds=20");
    assert.equal(options.method, "POST");
    assert.deepEqual(options.headers, { "xi-api-key": "unit-test-key" });
    return Response.json({ token: "short-lived-mock" });
  });
  const originalKey = process.env.ELEVENLABS_API_KEY;
  process.env.ELEVENLABS_API_KEY = "unit-test-key";
  const turn = { turnNumber: 1, turnPlayerId: first.playerId, offTurn: false };
  try {
    await assert.rejects(t.action(api.commanderVoice.issueToken, { ...credentials(), ...turn, sessionToken: "" }), /your own seat/);
    await assert.rejects(deckOwner.action(api.commanderVoice.issueToken, { ...credentials(1), ...turn, playerId: first.playerId }), /your own seat/);
    await assert.rejects(t.action(api.commanderVoice.issueToken, { ...credentials(1), ...turn }), /Respond out of turn/);
    await assert.rejects(t.action(api.commanderVoice.issueToken, { ...credentials(), ...turn, turnNumber: 0 }), /turn changed/);

    const guest = await t.action(api.commanderVoice.issueToken, { ...credentials(), ...turn });
    assert.deepEqual(guest.keyterms, []);
    const config = await deckOwner.action(api.commanderVoice.issueToken, { ...credentials(), ...turn });
    assert.deepEqual(config.keyterms, [commander.name]);
    assert.equal(config.token, "short-lived-mock");
    assert.equal(config.recordingSeconds, 12);
    assert.ok(!JSON.stringify(config).includes("unit-test-key"));

    const offTurn = await t.action(api.commanderVoice.issueToken, { ...credentials(1), ...turn, offTurn: true });
    assert.equal(offTurn.token, "short-lived-mock");
    assert.notEqual(first.playerId, second.playerId);
  } finally {
    if (originalKey === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = originalKey;
  }
});

test("rejects repeated issuance and rate limits a device before contacting ElevenLabs", async () => {
  const { t, first, credentials } = await fixture();
  const turn = { turnNumber: 1, turnPlayerId: first.playerId, offTurn: false };
  const token = credentials();
  await t.mutation(internal.voice.state.reserveToken, { ...token, ...turn });
  await assert.rejects(t.mutation(internal.voice.state.reserveToken, { ...token, ...turn }), /new recording/);
  for (let i = 0; i < 7; i++) {
    await t.mutation(internal.voice.state.reserveToken, { ...credentials(), ...turn });
  }
  await assert.rejects(t.mutation(internal.voice.state.reserveToken, { ...credentials(), ...turn }), /busy/);
});

test("reports an actionable error when the deployment has no key", async () => {
  const { t, first, credentials } = await fixture();
  const originalKey = process.env.ELEVENLABS_API_KEY;
  delete process.env.ELEVENLABS_API_KEY;
  try {
    await assert.rejects(t.action(api.commanderVoice.issueToken, {
      ...credentials(), turnNumber: 1, turnPlayerId: first.playerId, offTurn: false,
    }), /needs ELEVENLABS_API_KEY/);
  } finally {
    if (originalKey !== undefined) process.env.ELEVENLABS_API_KEY = originalKey;
  }
});

test("guest catalog results auto-record exact matches, confirm fuzzy matches, and return missing names", async (test) => {
  const { t, reserve, board } = await fixture();
  mockFetch(test, async (url: string) => {
    const query = new URL(url);
    const exact = query.searchParams.get("q");
    if (exact?.includes(ring.name)) return Response.json({ data: [ring] });
    if (query.searchParams.get("fuzzy") === "Comand Towr") return Response.json(tower);
    return new Response(null, { status: 404 });
  });
  const token = await reserve();
  const match = requireChoices(await t.action(api.commanderVoice.resolve, { ...token, transcript: "Cast Sol Ring." }));
  assert.equal(match.automatic, true);
  const duplicates = await Promise.all([
    t.mutation(api.voice.state.record, recordArgs(token, ring.id)),
    t.mutation(api.voice.state.record, recordArgs(token, ring.id)),
  ]);
  assert.deepEqual(duplicates[0], duplicates[1]);
  assert.equal((await board()).cards.length, 1);

  const again = await reserve();
  const repeat = requireChoices(await t.action(api.commanderVoice.resolve, { ...again, transcript: "Cast Sol Ring." }));
  assert.equal(repeat.automatic, false);
  assert.equal(repeat.choices[0].sources[0].movable, false);
  await t.mutation(api.voice.state.record, { ...recordArgs(again, ring.id), selection: "new" });
  assert.equal((await board()).cards.length, 2);

  const fuzzyToken = await reserve();
  const fuzzy = requireChoices(await t.action(api.commanderVoice.resolve, { ...fuzzyToken, transcript: "Play Comand Towr." }));
  assert.equal(fuzzy.choices[0].card.name, tower.name);
  assert.equal(fuzzy.automatic, false);

  const missing = await reserve();
  assert.deepEqual(await t.action(api.commanderVoice.resolve, { ...missing, transcript: "Cast Mystery Spell." }), {
    kind: "missing", name: "Mystery Spell",
  });
});

test("rejects stale commands after a turn cycles, and records an off-turn action on its own seat", async (test) => {
  const { t, game, second, reserve, board } = await fixture();
  mockFetch(test, async () => Response.json({ data: [tower] }));
  const stale = await reserve();
  await t.action(api.commanderVoice.resolve, { ...stale, transcript: "Play Command Tower." });
  await t.mutation(api.games.nextTurn, { gameId: game.gameId });
  await t.mutation(api.games.nextTurn, { gameId: game.gameId });
  await assert.rejects(t.mutation(api.voice.state.record, recordArgs(stale, tower.id)), /turn changed/);
  const response = await reserve(1);
  await t.action(api.commanderVoice.resolve, { ...response, transcript: "Play Command Tower." });
  await t.mutation(api.voice.state.record, recordArgs(response, tower.id));
  assert.equal((await board()).cards[0].controllerId, second.playerId);

  const cancelled = await reserve();
  await t.action(api.commanderVoice.resolve, { ...cancelled, transcript: "Play Command Tower." });
  await t.mutation(api.voice.state.cancel, cancelled);
  await assert.rejects(t.mutation(api.voice.state.record, recordArgs(cancelled, tower.id)), /expired/);
});

test("a catalog response arriving after cancellation cannot publish choices or cast a card", async (test) => {
  const { t, reserve, board } = await fixture();
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  mockFetch(test, async () => {
    started.resolve();
    return response.promise;
  });

  const command = await reserve();
  const lookup = t.action(api.commanderVoice.resolve, { ...command, transcript: "Cast Sol Ring." });
  const rejected = assert.rejects(lookup, /expired/);
  await started.promise;
  await t.mutation(api.voice.state.cancel, command);
  response.resolve(Response.json({ data: [ring] }));
  await rejected;
  assert.equal((await board()).cards.length, 0);
});

test("voice and manual casting move the tracked commander, and targeted undo preserves intervening actions", async (test) => {
  const { t, game, first, second, reserve, board } = await fixture();
  mockFetch(test, async () => { throw new Error("Unexpected network call"); });
  await t.mutation(api.cards.setCommander, { gameId: game.gameId, playerId: first.playerId, scryfallId: commander.id });
  const sourceId = (await board()).players[0].commanderCardId!;
  const command = await reserve();
  const match = requireChoices(await t.action(api.commanderVoice.resolve, { ...command, transcript: "Cast my commander." }));
  assert.equal(match.automatic, true);
  await t.mutation(api.voice.state.record, recordArgs(command, commander.id));
  assert.equal((await board()).cards.length, 1);
  assert.equal((await board()).cards[0]._id, sourceId);
  assert.equal((await board()).cards[0].zone, "battlefield");

  const intervening = await t.mutation(api.cards.castCard, { gameId: game.gameId, playerId: second.playerId, scryfallId: ring.id });
  await assert.rejects(t.mutation(api.voice.state.undo, { ...command, playerId: second.playerId }), /your own seat/);
  await t.mutation(api.voice.state.undo, command);
  const reverted = await board();
  assert.equal(reverted.cards.find((card) => card._id === sourceId)?.zone, "command");
  assert.equal(reverted.players[0].commanderCardId, sourceId);
  assert.ok(reverted.cards.some((card) => card._id === intervening));
  await assert.rejects(t.mutation(api.voice.state.undo, command), /already been undone/);

  const manual = await t.mutation(api.cards.castCard, { gameId: game.gameId, playerId: first.playerId, scryfallId: commander.id });
  assert.equal(manual, sourceId);
  assert.equal((await board()).cards.length, 2);
});

test("targeted undo leaves a later-changed card alone, including tap/untap cycles", async (test) => {
  const { t, reserve, board } = await fixture();
  mockFetch(test, async () => Response.json({ data: [ring] }));
  const command = await reserve();
  await t.action(api.commanderVoice.resolve, { ...command, transcript: "Cast Sol Ring." });
  const recorded = await t.mutation(api.voice.state.record, recordArgs(command, ring.id));
  assert.equal(recorded.kind, "success");
  if (recorded.kind !== "success") throw new Error("Expected a recorded play");
  const cardId = recorded.receipt.cardId;
  await t.mutation(api.cards.toggleTap, { cardId });
  await t.mutation(api.cards.toggleTap, { cardId });
  await assert.rejects(t.mutation(api.voice.state.undo, command), /card changed/);
  assert.equal((await board()).cards[0]._id, cardId);
});

test("spells require a resolved-graveyard confirmation and modal backs require confirmation", async (test) => {
  const { t, game, first, reserve, board } = await fixture();
  mockFetch(test, async (url: string) => Response.json({
    data: [decodeURIComponent(url).includes(swords.name) ? swords : split],
  }));
  const spell = await reserve();
  const match = requireChoices(await t.action(api.commanderVoice.resolve, { ...spell, transcript: "Cast Swords to Plowshares." }));
  assert.equal(match.automatic, false);
  assert.equal(match.choices[0].card.destination, "graveyard");
  await assert.rejects(t.mutation(api.cards.castCard, {
    gameId: game.gameId, playerId: first.playerId, scryfallId: swords.id,
  }), /Confirm/);
  await t.mutation(api.voice.state.record, recordArgs(spell, swords.id));
  assert.equal((await board()).cards.length, 0);
  await t.mutation(api.voice.state.record, { ...recordArgs(spell, swords.id), selection: "new" });
  assert.equal((await board()).cards[0].zone, "graveyard");

  const land = await reserve();
  const modal = requireChoices(await t.action(api.commanderVoice.resolve, { ...land, transcript: "Play Bala Ged Sanctuary." }));
  assert.equal(modal.automatic, false);
  assert.equal(modal.choices[0].card.destination, "battlefield");
  assert.equal(modal.choices[0].card.typeLine, "Land");
});

test("an uncertain source can be chosen by ID and stale source choices are rejected", async (test) => {
  const { t, game, first, reserve, board } = await fixture();
  mockFetch(test, async () => Response.json({ data: [ring] }));
  const cardId: Id<"cards"> = await t.mutation(api.cards.castCard, { gameId: game.gameId, playerId: first.playerId, scryfallId: ring.id });
  await t.mutation(api.cards.moveCard, { cardId, zone: "graveyard" });
  const token = await reserve();
  const match = requireChoices(await t.action(api.commanderVoice.resolve, { ...token, transcript: "Cast Sol Ring." }));
  assert.equal(match.automatic, false);
  const [source] = match.choices[0].sources;
  assert.equal(source.movable, true);
  await t.mutation(api.cards.moveCard, { cardId, zone: "exile" });
  await assert.rejects(t.mutation(api.voice.state.record, {
    ...recordArgs(token, ring.id), selection: "tracked", source: { id: source.id, revision: source.revision },
  }), /card moved or changed/);

  const fresh = await reserve();
  const updated = requireChoices(await t.action(api.commanderVoice.resolve, { ...fresh, transcript: "Cast Sol Ring." }));
  await t.mutation(api.voice.state.record, {
    ...recordArgs(fresh, ring.id), selection: "tracked", source: { id: cardId, revision: updated.choices[0].sources[0].revision },
  });
  assert.equal((await board()).cards.length, 1);
  assert.equal((await board()).cards[0].zone, "battlefield");
});

"use node";

import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { action, type ActionCtx } from "./_generated/server";
import { candidateFor, scryfallIdPattern, type CatalogCard } from "./voice/catalog";
import { cardNames, matchDeck, normalizeName, parseCommand } from "./voice/commands";
import { providerSessionSeconds, recordingSeconds, voiceCredentials, type VoiceCandidate, type VoiceResult } from "./voice/types";

const tokenUrl = "https://api.elevenlabs.io/v1/single-use-token/realtime_scribe";
const defaultModel = "scribe_v3_live";
const models = [defaultModel, "scribe_v2_realtime"];

export const issueToken = action({
  args: {
    ...voiceCredentials,
    turnNumber: v.number(),
    turnPlayerId: v.id("players"),
    offTurn: v.boolean(),
  },
  handler: async (ctx, { turnNumber, turnPlayerId, offTurn, ...credentials }): Promise<{
    token: string; modelId: string; keyterms: string[]; recordingSeconds: number; zeroRetention: boolean;
  }> => {
    const keyterms = await ctx.runMutation(internal.voice.state.reserveToken, {
      ...credentials, turnNumber, turnPlayerId, offTurn,
    });
    const apiKey = process.env.ELEVENLABS_API_KEY?.trim();
    if (!apiKey) throw new ConvexError("Voice casting needs ELEVENLABS_API_KEY on this Convex deployment.");
    const modelId = process.env.ELEVENLABS_SCRIBE_MODEL?.trim() || defaultModel;
    if (!models.includes(modelId)) {
      throw new ConvexError("Set ELEVENLABS_SCRIBE_MODEL to scribe_v3_live or scribe_v2_realtime on Convex.");
    }

    let response: Response;
    try {
      response = await fetch(`${tokenUrl}?max_session_duration_seconds=${providerSessionSeconds}`, {
        method: "POST",
        headers: { "xi-api-key": apiKey },
        signal: AbortSignal.timeout(6_000),
      });
    } catch {
      throw new ConvexError("Could not reach ElevenLabs. Try again or use card search.");
    }
    if (response.status === 401 || response.status === 403) {
      throw new ConvexError("ElevenLabs rejected the key. Check its Speech to Text access and workspace settings.");
    }
    if (response.status === 429) {
      throw new ConvexError("ElevenLabs is busy. Wait a moment or use card search.");
    }
    if (!response.ok) throw new ConvexError("ElevenLabs could not open a recording. Check provider access and credits.");
    const body: { token?: unknown } = await response.json().catch(() => ({}));
    if (typeof body.token !== "string" || !body.token) {
      throw new ConvexError("ElevenLabs returned an invalid recording token. Try again.");
    }
    await ctx.runQuery(internal.voice.state.checkTokenContext, credentials);
    return {
      token: body.token, modelId, keyterms, recordingSeconds,
      zeroRetention: process.env.ELEVENLABS_ZERO_RETENTION === "true",
    };
  },
});

async function scryfall<T>(path: string): Promise<T | null> {
  await new Promise((resolve) => setTimeout(resolve, 100));
  let response: Response;
  try {
    response = await fetch(`https://api.scryfall.com/cards/${path}`, {
      headers: { "User-Agent": "BoardState/0.1 (MTG companion app)", "Accept": "application/json" },
      signal: AbortSignal.timeout(4_000),
    });
  } catch {
    throw new ConvexError("Could not reach the card catalog. Try again or use card search.");
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new ConvexError("The card catalog is unavailable. Try again or use card search.");
  return await response.json() as T;
}

async function byId(ctx: ActionCtx, id: string, phrase: string): Promise<VoiceCandidate | null> {
  if (!scryfallIdPattern.test(id)) return null;
  const cached = await ctx.runQuery(internal.voice.catalog.fromCache, { scryfallId: id, phrase });
  if (cached) return cached;
  const card = await scryfall<CatalogCard>(id);
  return card ? candidateFor(card, phrase) : null;
}

async function exactCatalog(name: string) {
  const query = encodeURIComponent(`game:paper !"${name.replace(/["\\]/g, "")}"`);
  const found = await scryfall<{ data: CatalogCard[]; has_more?: boolean }>(
    `search?q=${query}&unique=cards`,
  );
  const cards = found?.data ?? [];
  const choices = cards.filter((card) => cardNames(card.name).includes(normalizeName(name)))
    .slice(0, 3)
    .flatMap((card) => candidateFor(card, name) ?? []);
  return {
    choices,
    automatic: !found?.has_more && cards.length === 1 && choices.length === 1 &&
      normalizeName(choices[0].name) === normalizeName(name),
  };
}

async function globalCatalog(name: string) {
  const exact = await exactCatalog(name);
  if (exact.choices.length) return exact;

  // Scryfall's named lookup uses spelling similarity. Its result never
  // qualifies for automatic casting, including when only one result is returned.
  const fuzzy = await scryfall<CatalogCard>(`named?fuzzy=${encodeURIComponent(name)}`);
  const candidate = fuzzy && candidateFor(fuzzy, name);
  return { choices: candidate ? [candidate] : [], automatic: false };
}

export const resolve = action({
  args: { ...voiceCredentials, transcript: v.string() },
  handler: async (ctx, { transcript, ...credentials }): Promise<VoiceResult> => {
    const started = await ctx.runMutation(internal.voice.state.beginResolution, credentials);
    if (started.kind === "success") return started;
    if (started.kind === "ready") return started.prompt;

    const command = parseCommand(transcript);
    if (!command) return { kind: "invalid" };
    const { commander, deck } = started;
    let choices: VoiceCandidate[] = [];
    let automatic = false;
    if (command.intent === "commander") {
      if (!commander) return { kind: "missing", name: "", message: "Choose your commander in My Board first." };
      const card = await byId(ctx, commander.scryfallId, commander.name);
      if (card) choices = [{ ...card, commanderCardId: commander._id }];
      automatic = true;
    } else {
      const entries = commander && commander.name !== "Unknown Card"
        ? [{ name: commander.name, scryfallId: commander.scryfallId }, ...deck]
        : deck;
      const match = matchDeck(command.name, entries);
      for (const entry of match.choices) {
        const candidate = entry.scryfallId && await byId(ctx, entry.scryfallId, command.name);
        if (candidate && cardNames(candidate.name).includes(normalizeName(entry.name))) {
          choices.push(candidate);
        } else {
          const exact = await exactCatalog(entry.name);
          choices.push(...exact.choices);
        }
      }
      automatic = match.automatic && match.choices.length === 1 &&
        Boolean(match.choices[0]?.scryfallId) && choices.length === 1;
      if (!match.choices.length) {
        ({ choices, automatic } = await globalCatalog(command.name));
      }
    }

    const unique = new Map(choices.map((card) => [normalizeName(card.name), card]));
    if (!unique.size) {
      return { kind: "missing", name: command.intent === "commander" ? commander?.name ?? "" : command.name };
    }
    return await ctx.runMutation(internal.voice.state.saveChoices, {
      ...credentials, candidates: [...unique.values()].slice(0, 3), automatic,
    });
  },
});

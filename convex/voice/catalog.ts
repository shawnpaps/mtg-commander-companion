import { internalQuery } from "../_generated/server";
import { v } from "convex/values";
import { normalizeName } from "./commands";
import type { VoiceCandidate } from "./types";
import { cardTypes, isInstantOrSorcery } from "../cardType";

type ScryfallFace = {
  name?: string;
  type_line?: string;
  image_uris?: Record<string, string>;
};

export type CatalogCard = ScryfallFace & {
  id: string;
  name: string;
  layout?: string;
  card_faces?: ScryfallFace[];
  games?: string[];
};

export const scryfallIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function candidateFor(card: CatalogCard, phrase: string): VoiceCandidate | null {
  if (!scryfallIdPattern.test(card.id) || !card.name || card.games?.includes("paper") === false ||
      ["token", "double_faced_token", "emblem", "art_series"].includes(card.layout ?? "")) return null;
  const faces = card.card_faces ?? [];
  const faceIndex = faces.findIndex(({ name }) => name && normalizeName(name) === normalizeName(phrase));
  const back = faceIndex > 0;
  if (back && !["modal_dfc", "split", "adventure", "flip"].includes(card.layout ?? "")) return null;
  const face = faces[Math.max(0, faceIndex)];
  const typeLine = face?.type_line ?? card.type_line?.split(" // ")[0];
  if (!typeLine) return null;
  const types = cardTypes(typeLine);
  const spell = isInstantOrSorcery(typeLine);
  if (!spell && !/\b(?:Artifact|Battle|Creature|Enchantment|Land|Planeswalker)\b/i.test(types)) {
    return null;
  }
  const images = face?.image_uris ?? card.image_uris;
  return {
    scryfallId: card.id,
    name: card.name,
    typeLine,
    imageUrl: images?.normal ?? images?.large ?? images?.small,
    destination: spell ? "graveyard" : "battlefield",
    confirmFace: back || undefined,
  };
}

export const fromCache = internalQuery({
  args: { scryfallId: v.string(), phrase: v.string() },
  handler: async (ctx, { scryfallId, phrase }) => {
    const row = await ctx.db.query("cardCache")
      .withIndex("by_scryfall", (q) => q.eq("scryfallId", scryfallId)).unique();
    if (!row) return null;
    return candidateFor({
      ...(row.oracleData as CatalogCard),
      id: row.scryfallId,
      name: row.name,
      image_uris: row.imageUris,
    }, phrase);
  },
});

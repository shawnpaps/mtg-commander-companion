import { v, type Infer } from "convex/values";
import type { Id } from "../_generated/dataModel";

export const recordingSeconds = 12;
export const providerSessionSeconds = 20;

export const voiceCredentials = {
  gameId: v.id("games"),
  playerId: v.id("players"),
  sessionToken: v.string(),
  commandId: v.string(),
};

export const voiceCandidate = v.object({
  scryfallId: v.string(),
  name: v.string(),
  imageUrl: v.optional(v.string()),
  typeLine: v.string(),
  destination: v.union(v.literal("battlefield"), v.literal("graveyard")),
  commanderCardId: v.optional(v.id("cards")),
  confirmFace: v.optional(v.boolean()),
});

export type VoiceCandidate = Infer<typeof voiceCandidate>;

export const voiceReceipt = v.object({
  name: v.string(),
  destination: v.union(v.literal("battlefield"), v.literal("graveyard")),
  cardId: v.id("cards"),
  logId: v.id("gameLog"),
});

export type VoiceReceipt = Infer<typeof voiceReceipt>;

export type VoiceChoice = {
  card: VoiceCandidate;
  sources: { id: Id<"cards">; zone: string; revision: number; movable: boolean }[];
};

export type VoicePrompt = {
  kind: "choices";
  choices: VoiceChoice[];
  automatic: boolean;
};

export type VoiceResult =
  | VoicePrompt
  | { kind: "success"; receipt: VoiceReceipt }
  | { kind: "missing"; name: string; message?: string }
  | { kind: "invalid" };

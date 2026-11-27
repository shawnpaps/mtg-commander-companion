<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import Card from "../components/Card.vue";
import CardSearch, { type SearchResult } from "../components/CardSearch.vue";
import CommanderPicker from "../components/CommanderPicker.vue";
import DeckList from "../components/DeckList.vue";
import CommanderVoice from "../components/CommanderVoice.vue";
import { api } from "@convex/_generated/api";
import { useAction, useMutation, useQuery } from "../lib/useConvex";
import { convexAuthenticated } from "../lib/auth";
import { playerId } from "../lib/store";
import { groupCards } from "../lib/cardTypes";
import { isInstantOrSorcery } from "@convex/cardType";
import type { Doc, Id } from "@convex/_generated/dataModel";

const props = defineProps<{
  gameId: Id<"games">;
  format: string;
  players: Doc<"players">[];
  cards: Doc<"cards">[];
  voiceTurn?: { playerId: Id<"players">; turnNumber: number; turnPlayerId: Id<"players"> };
}>();

const ZONES = [
  { id: "battlefield", label: "Battlefield" },
  { id: "graveyard", label: "Graveyard" },
  { id: "exile", label: "Exile" },
  { id: "command", label: "Command" },
] as const;

const castCard = useMutation(api.cards.castCard);
const fetchCard = useAction(api.scryfall.fetchCard);
const zone = ref<(typeof ZONES)[number]["id"]>("battlefield");
const search = ref<InstanceType<typeof CardSearch>>();
const voice = ref<InstanceType<typeof CommanderVoice>>();
const spellDialog = ref<HTMLDialogElement>();
const pendingSpell = ref<SearchResult>();
const casting = ref(false);
const castError = ref("");

const me = computed(
  () => props.players.find((p) => p._id === playerId.value) ?? null,
);

const mine = computed(() =>
  props.cards.filter((c) => c.controllerId === playerId.value),
);

const visible = computed(() =>
  mine.value
    .filter((c) => c.zone === zone.value)
    .sort((a, b) => a.position - b.position),
);

// The battlefield reads better split by card type; the other zones are just piles.
const sections = computed(() =>
  zone.value === "battlefield"
    ? groupCards(visible.value)
    : [{ group: null, cards: visible.value }],
);

const countIn = (id: string) => mine.value.filter((c) => c.zone === id).length;

// The deck attached to this seat at join time. Only its owner can read the list,
// so this resolves to null for a guest or another player's seat.
const deckId = computed(() => me.value?.deckId ?? null);
const deck = useQuery(api.decks.getDeck, () =>
  deckId.value && convexAuthenticated.value ? { deckId: deckId.value } : null,
);

// Everything already on the table, so the deck list can mark what's been cast.
const inPlayIds = computed(() => mine.value.map((c) => c.scryfallId));

async function cast(result: SearchResult, resolvedToGraveyard = false) {
  const actingPlayer = me.value;
  if (!actingPlayer || casting.value) return;
  casting.value = true;
  castError.value = "";
  try {
    const typeLine = result.typeLine ?? (props.format === "commander"
      ? (await fetchCard({ scryfallId: result.scryfallId }))?.typeLine
      : undefined);
    if (props.format === "commander" && !typeLine) {
      castError.value = "Could not verify this card's type. Try searching for the card again.";
      return;
    }
    if (props.format === "commander" && isInstantOrSorcery(typeLine) && !resolvedToGraveyard) {
      pendingSpell.value = { ...result, typeLine };
      await nextTick();
      spellDialog.value?.showModal();
      return;
    }
    await castCard({
      gameId: props.gameId, playerId: actingPlayer._id, scryfallId: result.scryfallId,
      resolvedToGraveyard: resolvedToGraveyard || undefined,
    });
  } catch {
    castError.value = "Could not record this card. Check your board before trying again.";
  } finally {
    casting.value = false;
  }
}

async function confirmSpell() {
  const spell = pendingSpell.value;
  if (!spell) return;
  spellDialog.value?.close();
  await cast(spell, true);
}
</script>

<template>
  <div class="mx-auto w-full max-w-4xl px-3 py-4">
    <CommanderVoice
      v-if="voiceTurn"
      ref="voice"
      :game-id="gameId"
      v-bind="voiceTurn"
      @search="search?.openFor($event)"
    />

    <CommanderPicker
      v-if="me && format === 'commander'"
      :game-id="gameId"
      :player="me"
      :cards="cards"
    />

    <div class="mb-4 flex gap-1.5 overflow-x-auto pb-1">
      <button
        v-for="z in ZONES"
        :key="z.id"
        class="shrink-0 rounded-full border px-3.5 py-1.5 text-xs transition-colors"
        :class="
          zone === z.id
            ? 'border-board-accent bg-board-accent/10 text-board-accent'
            : 'border-board-edge text-fg-muted'
        "
        @click="zone = z.id"
      >
        {{ z.label }}
        <span class="ml-1 text-fg-subtle">{{ countIn(z.id) }}</span>
      </button>
    </div>

    <div v-if="visible.length" class="flex flex-col gap-5">
      <section v-for="section in sections" :key="section.group ?? 'all'">
        <h3
          v-if="section.group"
          class="mb-2 flex items-baseline gap-2 text-[11px] font-medium uppercase tracking-wide text-fg-muted"
        >
          {{ section.group }}
          <span class="text-fg-subtle">{{ section.cards.length }}</span>
        </h3>
        <TransitionGroup
          tag="div"
          name="cards"
          class="grid grid-cols-3 gap-2 sm:grid-cols-5 lg:grid-cols-7"
        >
          <Card
            v-for="card in section.cards"
            :key="card._id"
            :card="card"
            :players="players"
            interactive
          />
        </TransitionGroup>
      </section>
    </div>

    <p v-else class="py-12 text-center text-sm text-fg-subtle">
      Nothing in your {{ zone }}.
    </p>

    <div class="mt-6 flex flex-col gap-2">
      <CardSearch
        ref="search"
        label="+ Cast a card"
        :disabled="!me"
        @opened="voice?.stop()"
        @select="cast"
      />
      <DeckList
        v-if="deckId && deck"
        :deck-id="deckId"
        :deck-name="deck.name"
        :in-play-ids="inPlayIds"
        @opened="voice?.stop()"
        @select="cast"
      />
      <p v-if="castError" role="alert" class="text-sm text-fg-secondary">{{ castError }}</p>
    </div>

    <dialog
      ref="spellDialog"
      aria-labelledby="resolve-spell-title"
      class="m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-board-edge-strong bg-board-panel p-4 text-fg backdrop:bg-black/70"
      @close="pendingSpell = undefined"
    >
      <h2 id="resolve-spell-title" class="font-semibold">{{ pendingSpell?.name }}</h2>
      <p class="mt-2 text-sm text-fg-secondary">
        Confirm that the spell resolved to your graveyard. BoardState records the result of your physical game.
      </p>
      <div class="mt-4 flex flex-wrap gap-2">
        <button type="button" autofocus class="min-h-11 rounded-lg border border-board-edge-strong px-3 text-sm" @click="spellDialog?.close()">Cancel</button>
        <button type="button" class="min-h-11 rounded-lg bg-board-accent px-3 text-sm font-semibold text-zinc-950" @click="confirmSpell">Record in graveyard</button>
      </div>
    </dialog>
  </div>
</template>

<style scoped>
/* Layout shifts when cards move between zones; motion handles enter/exit
   inside Card itself, this just keeps the reflow from snapping. */
.cards-move {
  transition: transform 0.28s cubic-bezier(0.22, 1, 0.36, 1);
}
</style>

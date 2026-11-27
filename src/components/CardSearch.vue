<script setup lang="ts">
import { nextTick, onScopeDispose, ref, watch } from "vue";
import { api } from "@convex/_generated/api";
import { useAction } from "../lib/useConvex";

export type SearchResult = {
  scryfallId: string;
  name: string;
  typeLine?: string;
  imageUrl?: string;
};

const props = withDefaults(
  defineProps<{
    label: string;
    placeholder?: string;
    commanderOnly?: boolean;
    disabled?: boolean;
    variant?: "dashed" | "solid";
  }>(),
  { variant: "dashed" },
);

const emit = defineEmits<{ select: [result: SearchResult]; opened: [] }>();

const searchCards = useAction(api.scryfall.searchCards);

const open = ref(false);
const term = ref("");
const results = ref<SearchResult[]>([]);
const loading = ref(false);
const searchFailed = ref(false);
const input = ref<HTMLInputElement>();

let debounce: ReturnType<typeof setTimeout> | undefined;
let seq = 0;

watch([term, open], ([value, isOpen]) => {
  clearTimeout(debounce);
  const mine = ++seq;
  results.value = [];
  searchFailed.value = false;
  loading.value = isOpen && value.trim().length >= 2;
  if (!loading.value) return;
  debounce = setTimeout(async () => {
    try {
      const found = await searchCards({
        query: value.trim(),
        commanderOnly: props.commanderOnly,
      });
      if (mine === seq) results.value = found;
    } catch {
      if (mine === seq) searchFailed.value = true;
    } finally {
      if (mine === seq) loading.value = false;
    }
  }, 300);
}, { flush: "sync" });

onScopeDispose(() => {
  clearTimeout(debounce);
  seq += 1;
});

function openFor(value = term.value) {
  if (props.disabled) return;
  term.value = value;
  open.value = true;
  emit("opened");
  void nextTick(() => input.value?.focus());
}
defineExpose({ openFor });

function choose(result: SearchResult) {
  open.value = false;
  term.value = "";
  results.value = [];
  emit("select", result);
}
</script>

<template>
  <div>
    <button
      class="w-full rounded-xl py-3 text-sm transition-colors active:bg-board-panel"
      :class="
        variant === 'solid'
          ? 'bg-board-accent font-semibold text-zinc-950'
          : 'border border-dashed border-board-edge text-fg-muted'
      "
      :disabled="disabled"
      @click="openFor()"
    >
      {{ label }}
    </button>

    <Teleport to="body">
      <div v-if="open" class="fixed inset-0 z-50 flex flex-col bg-board-bg">
        <div class="flex items-center gap-2 border-b border-board-edge p-3">
          <input
            ref="input"
            v-model="term"
            type="search"
            aria-label="Search for a card"
            :placeholder="placeholder ?? 'Search Scryfall…'"
            class="flex-1 rounded-xl border border-board-edge-strong bg-board-panel px-4 py-3 text-base outline-none focus:border-board-accent"
          />
          <button class="px-3 text-sm text-fg-tertiary" @click="open = false">
            Cancel
          </button>
        </div>

        <div class="flex-1 overflow-y-auto p-3">
          <p v-if="loading" class="py-6 text-center text-xs text-fg-subtle">
            Searching…
          </p>
          <p v-else-if="searchFailed" class="py-6 text-center text-xs text-fg-subtle">
            Search is unavailable. Try again in a moment.
          </p>
          <p
            v-else-if="term.trim().length >= 2 && !results.length"
            class="py-6 text-center text-xs text-fg-subtle"
          >
            No cards matched.
          </p>
          <ul class="flex flex-col gap-1">
            <li v-for="result in results" :key="result.scryfallId">
              <button
                class="flex w-full items-center gap-3 rounded-xl p-2 text-left active:bg-board-panel"
                @click="choose(result)"
              >
                <img
                  v-if="result.imageUrl"
                  :src="result.imageUrl"
                  :alt="result.name"
                  class="h-16 w-12 shrink-0 rounded object-cover"
                />
                <span
                  v-else
                  class="h-16 w-12 shrink-0 rounded bg-board-panel"
                ></span>
                <span class="min-w-0">
                  <span class="block truncate text-sm">{{ result.name }}</span>
                  <span
                    v-if="result.typeLine"
                    class="block truncate text-[11px] text-fg-subtle"
                  >
                    {{ result.typeLine }}
                  </span>
                </span>
              </button>
            </li>
          </ul>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, watch } from "vue";
import { ConvexError } from "convex/values";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import type { VoiceChoice, VoicePrompt, VoiceReceipt } from "@convex/voice/types";
import { useAction, useMutation } from "../lib/useConvex";
import { getSessionToken } from "../lib/session";

const props = defineProps<{
  gameId: Id<"games">;
  playerId: Id<"players">;
  turnNumber: number;
  turnPlayerId: Id<"players">;
}>();
const emit = defineEmits<{ search: [name: string] }>();

const issueToken = useAction(api.commanderVoice.issueToken);
const resolve = useAction(api.commanderVoice.resolve);
const cancelCommand = useMutation(api.voice.state.cancel);
const record = useMutation(api.voice.state.record);
const undo = useMutation(api.voice.state.undo);

type Run = {
  credentials: {
    gameId: Id<"games">;
    playerId: Id<"players">;
    commandId: string;
    sessionToken: string;
  };
  close?: () => void;
  timer?: ReturnType<typeof setTimeout>;
};
type Feedback =
  | { phase: "idle" | "connecting" | "listening" | "processing" | "undone" }
  | { phase: "recording"; name: string }
  | { phase: "choices"; prompt: VoicePrompt }
  | { phase: "missing"; name: string; message?: string }
  | { phase: "error"; message: string }
  | { phase: "success"; receipt: VoiceReceipt; run: Run };

const feedback = ref<Feedback>({ phase: "idle" });
const partial = ref("");
const undoing = ref(false);
const undoError = ref("");
const ownTurn = computed(() => props.turnPlayerId === props.playerId);
const canStart = computed(() =>
  ["idle", "error", "success", "undone", "missing"].includes(feedback.value.phase),
);
let current: Run | undefined;

function closeRecording(run: Run) {
  clearTimeout(run.timer);
  run.close?.();
  run.close = undefined;
  partial.value = "";
}

function stop(message?: string) {
  if (current) {
    const run = current;
    current = undefined;
    closeRecording(run);
    void cancelCommand(run.credentials).catch(() => {});
  }
  feedback.value = message ? { phase: "error", message } : { phase: "idle" };
}

function messageFor(error: unknown, fallback: string) {
  return error instanceof ConvexError && typeof error.data === "string" ? error.data : fallback;
}

async function start() {
  if (!canStart.value) return;
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioContext ||
      !window.AudioWorkletNode || !window.WebSocket || !crypto.randomUUID) {
    feedback.value = { phase: "error", message: "Voice needs a supported browser, HTTPS and a microphone. Card search is available." };
    return;
  }

  const run: Run = {
    credentials: {
      gameId: props.gameId, playerId: props.playerId,
      commandId: crypto.randomUUID(), sessionToken: getSessionToken(),
    },
  };
  const turn = {
    turnNumber: props.turnNumber, turnPlayerId: props.turnPlayerId, offTurn: !ownTurn.value,
  };
  current = run;
  undoError.value = "";
  feedback.value = { phase: "connecting" };
  run.timer = setTimeout(() => {
    if (current === run) stop("Connecting timed out. Check microphone permissions and try again.");
  }, 18_000);

  try {
    const [{ openScribeRecording }, config] = await Promise.all([
      import("../lib/scribeRecording"),
      issueToken({ ...run.credentials, ...turn }),
    ]);
    if (current !== run) {
      void cancelCommand(run.credentials).catch(() => {});
      return;
    }
    const microphone = openScribeRecording(config, {
      ready: () => {
        if (current !== run) return;
        clearTimeout(run.timer);
        feedback.value = { phase: "listening" };
        run.timer = setTimeout(() => {
          if (current === run) stop("Recording timed out. Tap to try again or use card search.");
        }, config.recordingSeconds * 1000);
      },
      partial: (text) => { if (current === run) partial.value = text; },
      committed: (transcript) => { if (current === run) void finish(run, transcript); },
      failed: (message) => { if (current === run) stop(message); },
    });
    run.close = microphone.close;
  } catch (error) {
    if (current === run) stop(messageFor(error, "Could not start voice casting. Try again or use card search."));
  }
}

async function finish(run: Run, transcript: string) {
  closeRecording(run);
  feedback.value = { phase: "processing" };
  run.timer = setTimeout(() => {
    if (current === run) stop("The card lookup timed out. Try again or use card search.");
  }, 20_000);
  try {
    const result = await resolve({ ...run.credentials, transcript });
    if (current !== run) return;
    clearTimeout(run.timer);
    if (result.kind === "success") {
      showSuccess(run, result.receipt);
    } else if (result.kind === "choices") {
      feedback.value = { phase: "choices", prompt: result };
      if (result.automatic) await submit(result.choices[0], "automatic");
    } else if (result.kind === "missing") {
      stop();
      feedback.value = { phase: "missing", name: result.name, message: result.message };
    } else {
      stop("Say one command, such as “Cast Sol Ring” or “Play Command Tower.”");
    }
  } catch (error) {
    if (current === run) stop(messageFor(error, "Could not match that recording. Try again or use card search."));
  }
}

async function submit(
  choice: VoiceChoice,
  selection: "automatic" | "new" | "tracked",
  source?: VoiceChoice["sources"][number],
) {
  const run = current;
  if (!run || feedback.value.phase !== "choices") return;
  feedback.value = { phase: "recording", name: choice.card.name };
  try {
    const result = await record({
      ...run.credentials, scryfallId: choice.card.scryfallId, selection,
      source: source ? { id: source.id, revision: source.revision } : undefined,
    });
    if (current !== run) return;
    if (result.kind === "success") showSuccess(run, result.receipt);
    else feedback.value = { phase: "choices", prompt: result };
  } catch (error) {
    if (current === run) stop(messageFor(error, "Could not record that play. Check your board before trying again."));
  }
}

function showSuccess(run: Run, receipt: VoiceReceipt) {
  current = undefined;
  feedback.value = { phase: "success", receipt, run };
}

async function undoPlay() {
  const success = feedback.value;
  if (success.phase !== "success" || undoing.value) return;
  undoing.value = true;
  undoError.value = "";
  try {
    await undo(success.run.credentials);
    if (feedback.value === success) feedback.value = { phase: "undone" };
  } catch (error) {
    if (feedback.value === success) undoError.value = messageFor(error, "Could not undo this play. Check your connection.");
  } finally {
    undoing.value = false;
  }
}

function stopOnExit() {
  if (current) stop();
}
defineExpose({ stop: stopOnExit });

watch(() => [props.gameId, props.playerId, props.turnNumber, props.turnPlayerId], () => {
  if (current) stop("The turn changed. Tap the microphone to try again.");
}, { flush: "sync" });

onMounted(() => window.addEventListener("pagehide", stopOnExit));
onScopeDispose(() => {
  window.removeEventListener("pagehide", stopOnExit);
  stopOnExit();
});

const actionButton = "min-h-11 rounded-lg border border-board-edge-strong px-3 py-2 text-sm text-fg-secondary hover:border-board-accent";
</script>

<template>
  <section aria-label="Voice casting" class="mb-4 rounded-2xl border border-board-edge bg-board-panel/40 p-3">
    <button
      v-if="canStart"
      type="button"
      class="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold"
      :class="ownTurn ? 'bg-board-accent text-zinc-950' : 'border border-board-edge-strong text-fg-secondary'"
      :disabled="undoing"
      @click="start"
    >
      <span aria-hidden="true">🎙</span>
      {{ ownTurn ? 'Speak a card' : 'Respond out of turn' }}
    </button>

    <div aria-live="polite" aria-atomic="true" class="text-sm text-fg-secondary">
      <p v-if="feedback.phase === 'connecting'">Connecting…</p>
      <p v-else-if="feedback.phase === 'listening'">Listening… Say one card, then pause.</p>
      <p v-else-if="feedback.phase === 'processing'">Processing your command…</p>
      <p v-else-if="feedback.phase === 'recording'">Recording {{ feedback.name }} on the board…</p>
      <p v-else-if="feedback.phase === 'choices'">
        {{ feedback.prompt.choices.length > 1 ? 'Which card did you play?' : 'Confirm your play' }}
      </p>
      <p v-else-if="feedback.phase === 'success'" class="mt-2">
        Recorded <strong>{{ feedback.receipt.name }}</strong> in your {{ feedback.receipt.destination }}.
      </p>
      <p v-else-if="feedback.phase === 'undone'" class="mt-2">Play undone.</p>
      <p v-else-if="feedback.phase === 'missing'" class="mt-2">
        {{ feedback.message ?? `No clear match for “${feedback.name}”.` }}
      </p>
      <p v-else-if="feedback.phase === 'error'" class="mt-2">{{ feedback.message }}</p>
    </div>

    <p v-if="partial && feedback.phase === 'listening'" class="mt-1 break-words text-sm text-fg-muted">{{ partial }}</p>

    <ul v-if="feedback.phase === 'choices'" class="mt-2 space-y-2">
      <li v-for="choice in feedback.prompt.choices" :key="choice.card.scryfallId" class="rounded-xl border border-board-edge p-2">
        <div class="flex items-center gap-3">
          <img v-if="choice.card.imageUrl" :src="choice.card.imageUrl" alt="" class="h-16 w-12 rounded object-cover" />
          <div>
            <p class="text-sm font-semibold">{{ choice.card.name }}</p>
            <p class="text-xs text-fg-muted">{{ choice.card.typeLine }}</p>
          </div>
        </div>
        <p v-if="choice.card.destination === 'graveyard'" class="mt-2 text-xs text-fg-secondary">
          Confirm that the spell resolved to your graveyard. BoardState records the result of your physical game.
        </p>
        <p v-if="choice.sources.length" class="mt-2 text-xs text-fg-secondary">
          You already track this card in {{ [...new Set(choice.sources.map((source) => source.zone))].join(', ') }}.
          Choose a source or add a new copy.
        </p>
        <div class="mt-2 flex flex-wrap gap-2">
          <button type="button" :class="actionButton" @click="submit(choice, 'new')">
            {{ choice.sources.length ? 'Add new copy' : choice.card.destination === 'graveyard' ? 'Record in graveyard' : 'Record on battlefield' }}
            <span class="sr-only"> — {{ choice.card.name }}</span>
          </button>
          <button
            v-for="(source, index) in choice.sources.filter((entry) => entry.movable)"
            :key="source.id"
            type="button"
            :class="actionButton"
            @click="submit(choice, 'tracked', source)"
          >
            Move from {{ source.zone }}<template v-if="choice.sources.filter((entry) => entry.movable && entry.zone === source.zone).length > 1"> (copy {{ index + 1 }})</template>
          </button>
        </div>
      </li>
    </ul>

    <button
      v-if="['connecting', 'listening', 'processing', 'choices'].includes(feedback.phase)"
      type="button"
      :class="['mt-2', actionButton]"
      @click="stop()"
    >
      {{ feedback.phase === 'listening' ? 'Stop and discard' : 'Cancel' }}
    </button>
    <button v-if="feedback.phase === 'missing' && feedback.name" type="button" :class="['mt-2', actionButton]" @click="emit('search', feedback.name)">
      Search for {{ feedback.name }}
    </button>
    <template v-if="feedback.phase === 'success'">
      <button type="button" :class="['mt-2', actionButton]" :disabled="undoing" @click="undoPlay">
        {{ undoing ? 'Undoing…' : 'Undo' }}
      </button>
      <p v-if="undoError" role="alert" class="mt-2 text-sm text-fg-secondary">{{ undoError }}</p>
    </template>
  </section>
</template>

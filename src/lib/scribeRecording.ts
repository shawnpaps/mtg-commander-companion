import { CommitStrategy, RealtimeEvents, Scribe } from "@elevenlabs/client";

export function openScribeRecording(
  config: { token: string; modelId: string; keyterms: string[]; zeroRetention: boolean },
  callbacks: {
    ready: () => void;
    partial: (text: string) => void;
    committed: (text: string) => void;
    failed: (message: string) => void;
  },
  connect = Scribe.connect.bind(Scribe),
) {
  const connection = connect({
    token: config.token,
    modelId: config.modelId,
    keyterms: config.keyterms,
    languageCode: "en",
    commitStrategy: CommitStrategy.VAD,
    vadSilenceThresholdSecs: 1.5,
    enableLogging: config.zeroRetention ? false : undefined,
    microphone: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
  });

  let ended = false;
  let sessionStarted = false;
  let audioStarted = false;
  let listening = false;

  function notifyReady() {
    if (ended || listening || !sessionStarted || !audioStarted) return;
    listening = true;
    callbacks.ready();
  }

  function close() {
    if (ended) return;
    ended = true;
    connection.close();
  }

  function fail(message: string) {
    if (ended) return;
    close();
    callbacks.failed(message);
  }

  connection.on(RealtimeEvents.SESSION_STARTED, () => {
    sessionStarted = true;
    notifyReady();
  });
  connection.on(RealtimeEvents.AUDIO_STARTED, () => {
    audioStarted = true;
    notifyReady();
  });
  connection.on(RealtimeEvents.PARTIAL_TRANSCRIPT, ({ text }) => {
    if (!ended && listening) callbacks.partial(text.slice(0, 240));
  });
  connection.on(RealtimeEvents.COMMITTED_TRANSCRIPT, ({ text }) => {
    if (ended || !listening) return;
    // The first nonempty VAD commit ends this recording. Later provider events
    // (including duplicate commits and timestamps) have no effect.
    if (!text.trim()) return;
    close();
    callbacks.committed(text);
  });
  connection.on(RealtimeEvents.ERROR, ({ message_type, error }) => {
    if (/permission|denied|disallowed|not.?allowed/i.test(error) && message_type === "error") {
      fail("Allow microphone access in your browser to use voice casting.");
    } else if (/device not found|no microphone|requested device|notreadable/i.test(error)) {
      fail("Could not access a microphone. Check your device or use card search.");
    } else if (message_type === "auth_error") {
      fail("The recording token expired or was rejected. Tap to try again.");
    } else if (message_type === "unaccepted_terms") {
      fail("Accept the Scribe terms in the ElevenLabs dashboard to enable recordings.");
    } else if (message_type === "quota_exceeded") {
      fail("ElevenLabs is out of credits. Use card search for now.");
    } else if (message_type === "session_time_limit_exceeded") {
      fail("The recording timed out. Tap to try again.");
    } else {
      fail("Voice recording failed. Check your connection or use card search.");
    }
  });
  connection.on(RealtimeEvents.CLOSE, () => fail("Voice disconnected. Tap to try again or use card search."));

  return { close };
}

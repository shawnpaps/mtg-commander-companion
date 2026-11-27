export type SpokenCommand = {
  intent: "cast" | "play" | "commander";
  name: string;
  payment?: string;
};

const amount = "(?:[0-9]{1,2}|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)";
const mana = `${amount}(?:[- ](?:white|blue|black|red|green|colorless|generic|mana)){0,2}`;
const payment = new RegExp(
  `^(?:i(?:'m| am) paying|paying|i pay|i'll pay|i will pay|pay) (${mana}(?:(?:,? and |, )${mana}){0,5}) to cast (.+)$`,
  "i",
);

// Anchor the verb and whitelist payment grammar. A question mark anywhere is
// enough to reject a command, even when the provider omits other punctuation.
export function parseCommand(transcript: string): SpokenCommand | null {
  if (transcript.length > 240 || /[?？;…]|\.{2,}/u.test(transcript)) return null;
  const text = transcript
    .replace(/[‘’]/g, "'")
    .trim()
    .replace(/^please[ ,]+/i, "")
    .replace(/[.!]+$/, "")
    .replace(/\s+/g, " ");

  const direct = /^(cast|play) (.+)$/i.exec(text);
  const withPayment = payment.exec(text);
  const intent = direct?.[1].toLowerCase() === "play" ? "play" : "cast";
  const name = (direct?.[2] ?? withPayment?.[2] ?? "").trim();
  if (!/[\p{L}\p{N}]/u.test(name) || name.length > 120) return null;

  // Reject trailing clauses and additional commands while allowing punctuation
  // found in printed names (including commas, apostrophes and face separators).
  if (/[.!]\s|(?:^|\s)(?:cast|play|pay|paying)\s|\b(?:if|should|would|unless|then|maybe|instead|never|don't|do not|not)\b/i.test(name)) {
    return null;
  }
  if (/^my commander$/i.test(name)) {
    return intent === "cast" ? { intent: "commander", name, payment: withPayment?.[1] } : null;
  }
  return { intent, name, payment: withPayment?.[1] };
}

export function normalizeName(name: string): string {
  return name.normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function cardNames(name: string): string[] {
  return [...new Set([name, ...name.split(/\s*\/\/\s*/)].map(normalizeName))];
}

type NamedCard = { name: string; scryfallId?: string };

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const row = [i];
    for (let j = 1; j <= right.length; j++) {
      row[j] = Math.min(row[j - 1] + 1, previous[j] + 1, previous[j - 1] + Number(left[i - 1] !== right[j - 1]));
    }
    previous = row;
  }
  return previous[right.length];
}

export function matchDeck<T extends NamedCard>(phrase: string, entries: T[]) {
  const name = normalizeName(phrase);
  const unique = new Map<string, T>();
  for (const entry of entries) {
    const key = normalizeName(entry.name);
    if (!unique.has(key) || !unique.get(key)?.scryfallId) unique.set(key, entry);
  }

  const exact = [...unique.values()].filter((entry) => cardNames(entry.name).includes(name));
  if (exact.length) {
    return { choices: exact.slice(0, 3), automatic: exact.length === 1 };
  }
  if (name.length < 5) return { choices: [], automatic: false };

  const ranked = [...unique.values()].flatMap((entry) => {
    const options = cardNames(entry.name).filter((alias) => Math.abs(alias.length - name.length) <= 3);
    const distance = Math.min(...options.map((alias) => editDistance(name, alias)));
    return distance <= 3 ? [{ entry, distance }] : [];
  }).sort((a, b) => a.distance - b.distance);

  const best = ranked[0]?.distance ?? Infinity;
  const maxAutomatic = name.length >= 13 ? 2 : name.length >= 7 ? 1 : 0;
  const automatic = best <= maxAutomatic && (ranked[1]?.distance ?? Infinity) - best >= 2;
  const choices = ranked
    .filter(({ distance }) => distance <= Math.min(3, Math.max(1, Math.floor(name.length / 5)), best + 1))
    .slice(0, 3).map(({ entry }) => entry);
  if (choices.length) return { choices, automatic };
  const prefixes = [...unique.values()].filter((entry) =>
    cardNames(entry.name).some((alias) => alias.startsWith(`${name} `)),
  );
  return { choices: prefixes.slice(0, 3), automatic: false };
}

export function voiceKeyterms(names: string[]): string[] {
  const terms = new Set<string>();
  let total = 0;
  for (const name of names) {
    for (const term of [name, ...name.split(/\s*\/\/\s*/)]) {
      const clean = term.trim();
      if (!clean || terms.has(clean) || total + clean.length > 1000) continue;
      terms.add(clean);
      total += clean.length;
      if (terms.size === 50) return [...terms];
    }
  }
  return [...terms];
}

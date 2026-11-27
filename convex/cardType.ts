/** Scryfall puts the printed card types before the subtype and face separators. */
export function cardTypes(typeLine?: string) {
  return typeLine?.split(/ — | \/\/ /, 1)[0] ?? "";
}

export function isInstantOrSorcery(typeLine?: string) {
  return /\b(?:Instant|Sorcery)\b/i.test(cardTypes(typeLine));
}

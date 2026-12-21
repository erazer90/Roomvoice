// Merkt sich, bei welchen Lautsprechern der schnelle Weg gerade nicht klappt. Nach einer Stunde wird er neu probiert.
const RETRY_MS = 60 * 60 * 1000;
const blocked = new Map();

export const fastPath = {
  allowed: (id) => !(Date.now() - (blocked.get(id) ?? -Infinity) < RETRY_MS),
  block: (id) => blocked.set(id, Date.now()),
  reset: () => blocked.clear(),
};

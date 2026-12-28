/** Putting a list in an order that says nothing about where its items came from. */

/** A whole number from 0 to n - 1, each as likely as the others. */
function randomBelow(n: number): number {
  // Numbers from the last, partial run of n are drawn again.
  const limit = 2 ** 32 - (2 ** 32 % n);
  const draw = new Uint32Array(1);
  do crypto.getRandomValues(draw);
  while (draw[0] >= limit);
  return draw[0] % n;
}

/** Fisher-Yates, in place. */
export function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomBelow(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

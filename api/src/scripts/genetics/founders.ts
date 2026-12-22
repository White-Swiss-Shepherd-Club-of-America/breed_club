/** Suggesting a founding group for the map. Script-only, like the rest of this folder. */
import { compareDogs } from "@breed-club/shared/genetics";

/** Below this percentage of markers with no letter in common, two dogs are close relatives. */
const CLOSE_BELOW = 1;

/**
 * The dogs left, in id order, after dropping close relatives: while any pair is close, the dog in
 * the most close pairs goes, the last by id among equals.
 */
export function suggestFounders(
  dogs: { id: string; codes: Uint8Array }[],
  chrom: Uint8Array
): string[] {
  const sorted = [...dogs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const close = sorted.map(() => new Set<number>());
  for (let i = 0; i < sorted.length; i++) {
    for (let l = i + 1; l < sorted.length; l++) {
      const { compared, oppositePct } = compareDogs(sorted[i].codes, sorted[l].codes, chrom);
      if (compared && oppositePct < CLOSE_BELOW) {
        close[i].add(l);
        close[l].add(i);
      }
    }
  }
  const dropped = new Set<number>();
  for (;;) {
    let worst = -1;
    close.forEach((pairs, i) => {
      if (pairs.size && (worst < 0 || pairs.size >= close[worst].size)) worst = i;
    });
    if (worst < 0) break;
    dropped.add(worst);
    for (const i of close[worst]) close[i].delete(worst);
    close[worst].clear();
  }
  return sorted.filter((_, i) => !dropped.has(i)).map((d) => d.id);
}

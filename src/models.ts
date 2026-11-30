import type { StateStore } from "./state.ts";
import type { ModelProfile, ModelSelectionStrategy } from "./types.ts";

/**
 * Returns an ordered list of model profiles to try (primary choice first,
 * remaining profiles as automatic fallbacks if the primary provider errors).
 */
export function selectModelOrder(
  models: ModelProfile[],
  strategy: ModelSelectionStrategy,
  state?: Pick<StateStore, "nextRoundRobinIndex">,
  rng: () => number = Math.random,
): ModelProfile[] {
  if (models.length <= 1) return [...models];

  if (strategy === "ordered") {
    return [...models];
  }

  if (strategy === "random") {
    const copy = [...models];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = copy[i]!;
      copy[i] = copy[j]!;
      copy[j] = tmp;
    }
    return copy;
  }

  // round-robin (default)
  const startIdx = state ? state.nextRoundRobinIndex(models.length) : 0;
  const ordered: ModelProfile[] = [];
  for (let i = 0; i < models.length; i++) {
    ordered.push(models[(startIdx + i) % models.length]!);
  }
  return ordered;
}

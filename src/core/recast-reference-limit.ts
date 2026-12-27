export function recastReferenceLimitReason(count: number): string | null {
  return count > 4
    ? `This look has ${count} images; recast uses at most 4. Choose which in Recast, or use a look with ≤ 4 images.`
    : null;
}

import type { CastLook } from "../lib/api";

export function CastLooksSummary({
  castLooks,
}: {
  castLooks?: CastLook[] | null;
}) {
  if (!castLooks?.length) return null;
  return (
    <div className="xs muted">
      {castLooks.map((look) => (
        <div key={look.castIndex}>
          Cast: {look.characterName} · {look.lookName} rev {look.revision} (
          {look.imageCount} {look.imageCount === 1 ? "image" : "images"})
        </div>
      ))}
    </div>
  );
}

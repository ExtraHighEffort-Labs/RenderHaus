import { firstNextStep } from "./next-step";

export function lockLookNextStep(s: { dirty: boolean; lockable: boolean; firstError?: string }) {
  return firstNextStep(
    s.dirty && { reason: "Save or discard your draft changes before locking.", action: { id: "save", label: "Review changes" } },
    !s.lockable && { reason: s.firstError || "This look has validation blockers.", action: { id: "references", label: "Fix: reference images" } },
  );
}

export function defaultLookNextStep(state: "draft" | "locked" | "archived") {
  return firstNextStep(
    state === "draft" && { reason: "Lock this look first.", action: { id: "lock", label: "Review Lock" } },
  );
}

export function imageActionNextStep(s: { full?: boolean }) {
  return firstNextStep(
    s.full && { reason: "Remove an image to add another.", action: { id: "references", label: "Review images" } },
  );
}

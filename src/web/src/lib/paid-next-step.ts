import { firstNextStep, type NextStep } from "./next-step";
import { cloudUnavailable, isCloudMode } from "./cloud-mode";

export type PaidStepState = {
  missing: NextStep | null;
  statusLoaded: boolean;
  minimaxConnected: boolean;
  elevenlabsConnected: boolean;
  busy: boolean;
  stale: boolean;
  estimateError: string | null;
  reviewed: boolean;
};

/** Shared ordering for raw paid controls; callers supply their first missing field. */
export function paidNextStep(s: PaidStepState): NextStep | null {
  return firstNextStep(
    s.missing,
    !s.statusLoaded && { reason: "Checking provider connections." },
    !s.minimaxConnected && (isCloudMode() ? { reason: cloudUnavailable("MiniMax") } : { reason: "Connect MiniMax to create a take.", action: { id: "connect-minimax", label: "Connect MiniMax" } }),
    !s.elevenlabsConnected && (isCloudMode() ? { reason: cloudUnavailable("ElevenLabs") } : { reason: "Connect ElevenLabs to create a take.", action: { id: "connect-elevenlabs", label: "Connect ElevenLabs" } }),
    s.busy && { reason: "Wait for the current request to finish." },
    s.stale && { reason: "Review the updated price before submitting.", action: { id: "review-price", label: "Review updated price" } },
    s.estimateError ? { reason: s.estimateError, action: { id: "retry-price", label: "Retry estimate" } } : null,
    !s.reviewed && { reason: "Waiting for the current estimate." },
  );
}

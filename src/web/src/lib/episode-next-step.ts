import { firstNextStep, type NextStep } from "./next-step";
import { cloudUnavailable, isCloudMode } from "./cloud-mode";

export function episodeProduceNextStep(state: {
  busy: boolean; saving: boolean; saveError: boolean;
  citation: boolean; script: boolean; character: boolean; ready: boolean;
  minimax: boolean; elevenlabs: boolean; estimateLoading: boolean; estimateError: string | null;
  blockers: readonly string[]; priced: boolean; needsVoice?: boolean;
  videoProvider?: string; videoProviderLabel?: string;
}): NextStep | null {
  const videoId = state.videoProvider && state.videoProvider !== "minimax" ? state.videoProvider : "minimax";
  const videoLabel = state.videoProvider && state.videoProvider !== "minimax" ? (state.videoProviderLabel ?? state.videoProvider) : "MiniMax";
  return firstNextStep(
    state.busy && { reason: "A slot action is already running." },
    state.saving && { reason: "Wait for the slot edits to save." },
    state.saveError && { reason: "Save the current edits before producing.", action: { id: "retry-save", label: "Retry save" } },
    !state.citation && { reason: "A source citation is required.", action: { id: "citation", label: "Add a citation" } },
    !state.script && { reason: "A script is required.", action: { id: "script", label: "Add a script" } },
    !state.character && { reason: "Choose a character.", action: { id: "character", label: "Choose a character" } },
    !state.elevenlabs && (isCloudMode() ? { reason: cloudUnavailable("ElevenLabs") } : { reason: "Connect ElevenLabs to produce voice.", action: { id: "elevenlabs", label: "Connect ElevenLabs" } }),
    !state.minimax && (isCloudMode() ? { reason: cloudUnavailable(videoLabel) } : { reason: `Connect ${videoLabel} to produce video.`, action: { id: videoId, label: `Connect ${videoLabel}` } }),
    !state.ready && { reason: isCloudMode() ? "This slot's engines aren't available on RenderHaus Cloud right now." : "Connect the providers to produce this slot." },
    state.blockers.length > 0 && { reason: state.blockers[0].startsWith("This look has ") ? state.blockers[0] : `Complete ${state.blockers[0]} before producing.` },
    state.needsVoice && { reason: "Generate a voice before producing video." },
    state.estimateLoading && { reason: "Wait for the current estimate." },
    !!state.estimateError && { reason: state.estimateError!, action: { id: "estimate", label: "Retry estimate" } },
    !state.priced && { reason: "Review a current estimate before producing." },
  );
}

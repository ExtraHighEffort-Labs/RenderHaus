import { paidNextStep, type PaidStepState } from "./paid-next-step";
export function voiceNextStep(s: Omit<PaidStepState, "missing"> & { text: boolean; voice: boolean }) {
  const missing = !s.text ? { reason: "Write a script to see the estimate.", action: { id: "script", label: "Write a script" } }
    : !s.voice ? { reason: "Choose a voice.", action: { id: "voice", label: "Choose a voice" } } : null;
  return paidNextStep({ ...s, missing });
}

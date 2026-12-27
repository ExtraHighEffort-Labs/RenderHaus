import { paidNextStep, type PaidStepState } from "./paid-next-step";
export function generateNextStep(s: Omit<PaidStepState, "missing"> & { prompt: boolean }) {
  return paidNextStep({ ...s, missing: s.prompt ? null : { reason: "Write a prompt to see the estimate.", action: { id: "prompt", label: "Write a prompt" } } });
}

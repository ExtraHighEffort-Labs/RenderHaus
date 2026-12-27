import { paidNextStep, type PaidStepState } from "./paid-next-step";
import type { TemplateIssue } from "./template-form-state";

export function templateNextStep(s: Omit<PaidStepState, "missing"> & {
  hasTemplate: boolean;
  issues: readonly TemplateIssue[];
  onlyDraftLooks: boolean;
}) {
  const look = s.issues.find((issue) => issue.field === "lookRevisionId");
  const issue = look ?? s.issues[0];
  const missing = !s.hasTemplate
    ? { reason: "Choose a camera template to continue.", action: { id: "template", label: "Choose a template" } }
    : issue
      ? { reason: issue.message, action: look && s.onlyDraftLooks
          ? { id: "characters", label: "Lock a look in Characters" }
          : { id: `field:${issue.field}`, label: look ? "Choose a locked look" : `Fix: ${issue.field.replace("fields.", "")}` } }
      : null;
  // The compiler owns audio probing; its duration errors are input blockers, not price failures.
  const audioError = s.estimateError && /audio reference is .*2–15/i.test(s.estimateError)
    ? { reason: s.estimateError, action: { id: "field:audioReference", label: "Choose a shorter voice take" } }
    : s.estimateError && /voice line; H3 would cut/i.test(s.estimateError)
      ? { reason: s.estimateError, action: { id: "field:duration", label: "Lengthen the duration" } }
      : null;
  return paidNextStep({ ...s, missing: missing ?? audioError, estimateError: audioError ? null : s.estimateError });
}

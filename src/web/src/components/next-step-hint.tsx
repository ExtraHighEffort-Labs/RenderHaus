import { CircleAlert } from "lucide-react";
import type { NextStep } from "../lib/next-step";
import "./next-step-hint.css";

// Visible reason beside a blocked control, never hover-only. Give the control
// aria-describedby={id} so assistive tech reads the same reason the operator sees.
export function NextStepHint({ id, step, onAction }: { id: string; step: NextStep | null; onAction?: (actionId: string) => void }) {
  if (!step) return null;
  const action = step.action;
  return (
    <span className="next-step" id={id}>
      <CircleAlert size={13} aria-hidden="true" />
      <span>{step.reason}</span>
      {action && onAction && (
        <button type="button" className="next-step-action" onClick={() => onAction(action.id)}>
          {action.label}
        </button>
      )}
    </span>
  );
}

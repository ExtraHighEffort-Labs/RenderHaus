import { paidNextStep, type PaidStepState } from "./paid-next-step";
import type { RecastCast } from "./recast-cast";
import { castProblem } from "./recast-cast";

export function recastNextStep(
  s: Omit<PaidStepState, "missing"> & {
    clip: boolean;
    cast: boolean;
    mapping: boolean;
    members?: RecastCast[];
  },
) {
  const problem = s.members ? castProblem(s.members) : null;
  const missing = !s.clip
    ? {
        reason: "Choose a source clip.",
        action: { id: "clip", label: "Choose a clip" },
      }
    : !s.cast
      ? {
          reason: "Add a cast photo.",
          action: { id: "cast", label: "Add a photo" },
        }
      : problem
          ? {
              reason: problem.reason,
              action: {
                id: `member-${problem.index}-${problem.target}`,
                label: "Fix cast",
              },
            }
          : !s.mapping
            ? {
                reason: "Describe who becomes whom.",
                action: { id: "mapping", label: "Describe the cast" },
              }
            : null;
  return paidNextStep({ ...s, missing });
}

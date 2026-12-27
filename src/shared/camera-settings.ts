import { z } from "zod";

export const cameraPresets = {
  steady: { intensity: 0.36, lead: 1.05, hold: 2, shutter: 0.28 },
  guided: { intensity: 0.65, lead: 0.8, hold: 1.35, shutter: 0.34 },
  brisk: { intensity: 0.9, lead: 0.56, hold: 0.85, shutter: 0.42 },
};
export const cameraSettingsSchema = z.strictObject({
  preset: z.enum(["steady", "guided", "brisk"]).optional(),
  intensity: z.number().min(0).max(1).optional().describe("0 locks the overview. 1 maximizes detail within framing constraints."),
  lead: z.number().min(0.2).max(3).optional().describe("Desired seconds to anticipate a target."),
  hold: z.number().min(0.25).max(6).optional().describe("Minimum preferred reading time in seconds."),
  shutter: z.number().min(0).max(1).optional().describe("Fraction of a frame exposed during motion."),
});
export type CameraSettings = z.infer<typeof cameraSettingsSchema>;
export function cameraSettings(input: CameraSettings = {}): Required<CameraSettings> {
  const preset = input.preset ?? "guided";
  return { preset, ...cameraPresets[preset], ...input };
}

const unit = z.number().min(0).max(1);
export const regionSchema = z.tuple([unit, unit, unit.positive(), unit.positive()])
  .refine(([x,y,w,h]) => x+w<=1.000001 && y+h<=1.000001, "Keep the rectangle inside the recording.");
export type Region = z.infer<typeof regionSchema>;

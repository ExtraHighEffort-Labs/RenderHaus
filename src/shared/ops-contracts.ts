export type OpsCheck = {
  id: string;
  status: "ok" | "warn" | "fail";
  value: unknown;
  threshold: unknown;
  message: string;
};
export type OpsHealth = { checks: OpsCheck[] };

export type PlanSelection =
  | { kind: "list"; id: string; version: number }
  | { kind: "tasks"; tasks: { id: string; version: number }[] };

export interface PlanTarget {
  projectId: string;
  branch: string;
  configVersion: number;
  bindingVersion: number;
}

export interface PlanItem {
  id: string;
  title: string;
  summary: string;
  acceptance: { id: string; text: string }[];
  sourceIds: string[];
  missing: string[];
  risks: string[];
}

export interface DraftStep {
  key: string;
  title: string;
  summary: string;
  reason: string;
  batch: number;
  itemIds: string[];
  covers: string[];
  sourceIds: string[];
  risks: string[];
}

export type PlanStatus =
  "planning" | "ready" | "incomplete" | "stale" | "failed" | "discarded";

export interface SpecPlan {
  id: string;
  groupId: string;
  selection: PlanSelection;
  target: Omit<PlanTarget, "projectId"> & { projectId: string | null };
  baseSha: string;
  adjustmentCount: number;
  version: number;
  status: PlanStatus;
  detail: string;
  items: PlanItem[];
  steps: DraftStep[];
  exclusions: Record<string, string>;
  gaps: string[];
  invalidItems: string[];
}

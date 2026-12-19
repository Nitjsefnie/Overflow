import { expect } from "vitest";

/** The EXPLAIN (FORMAT JSON) node fields read. */
export type ExplainPlanNode = {
  "Node Type": string;
  "Parent Relationship"?: string;
  "Join Type"?: string;
  "CTE Name"?: string;
  "Relation Name"?: string;
  "Plan Rows"?: number;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Rows Removed by Filter"?: number;
  Plans?: ExplainPlanNode[];
};

/** Every node of the single plan, root first. */
export function explainNodes(explainRows: readonly object[]): ExplainPlanNode[] {
  const explain = (Object.values(explainRows[0]!)[0] ?? []) as { Plan: ExplainPlanNode }[];
  expect(explain).toHaveLength(1);
  const walk = (node: ExplainPlanNode): ExplainPlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];
  return walk(explain[0]!.Plan);
}

/** Each node minus its children, for a message. */
export function planJson(nodes: readonly ExplainPlanNode[]): string {
  return `plan: ${JSON.stringify(nodes, (key, value) => (key === "Plans" ? undefined : value))}`;
}

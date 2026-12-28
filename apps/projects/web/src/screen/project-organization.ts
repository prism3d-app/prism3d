export const stages = { idea: "Idea", design: "Design", preparing: "Preparing", testing: "Testing", ready: "Ready" };
export const priorities = { high: "High", normal: "Normal", low: "Low" };
export const statuses = { active: "Active", set_aside: "Set aside", completed: "Complete" };

export type ProjectOrganization = {
  stage: keyof typeof stages | null;
  priority: keyof typeof priorities;
  status: keyof typeof statuses;
};

export type OrganizationChange =
  | { field: "stage"; value: ProjectOrganization["stage"] }
  | { field: "priority"; value: ProjectOrganization["priority"] }
  | { field: "status"; value: ProjectOrganization["status"] };

export function listedChoice<T extends Record<string, string>>(choices: T, value: unknown): value is keyof T {
  return typeof value === "string" && Object.hasOwn(choices, value);
}

export function isOrganization(value: unknown): value is ProjectOrganization {
  if (!value || typeof value !== "object") return false;
  return (
    "stage" in value &&
    (value.stage === null || listedChoice(stages, value.stage)) &&
    "priority" in value &&
    listedChoice(priorities, value.priority) &&
    "status" in value &&
    listedChoice(statuses, value.status)
  );
}

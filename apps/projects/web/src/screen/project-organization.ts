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

function organizationObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isOrganization(value: unknown): value is ProjectOrganization {
  if (!organizationObject(value)) return false;
  const { stage, priority, status } = value;
  return (
    (stage === null || listedChoice(stages, stage)) &&
    listedChoice(priorities, priority) &&
    listedChoice(statuses, status)
  );
}

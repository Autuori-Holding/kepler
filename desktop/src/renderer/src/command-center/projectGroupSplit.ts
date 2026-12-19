// Which sidebar project groups are shown as projects and which go under "Archived and linked".
export interface ProjectGroupLike {
  id: string;
  projectId?: string | null;
}

/**
 * A project is listed unless it was archived (the one in focus always is). It used to need a run too, so a
 * project created a minute ago landed under Archived and linked, next to repositories that are only attached.
 */
export function splitProjectGroups<G extends ProjectGroupLike>(
  groups: G[],
  archivedProjectIds: ReadonlySet<string>,
  focusedProjectId: string | null | undefined,
): { active: G[]; archived: G[] } {
  const active = groups.filter(
    (group) => !group.projectId || !archivedProjectIds.has(group.projectId) || group.projectId === focusedProjectId,
  );
  const archived = groups.filter((group) => Boolean(group.projectId) && !active.includes(group));
  return { active, archived };
}

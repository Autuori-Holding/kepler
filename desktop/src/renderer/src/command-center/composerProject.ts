/** The project a message goes to, in the order the owner would expect: the plan being worked, the folder
 * chosen in the composer, the project picked there, the one in view, the one focused in the sidebar, and
 * lastly the first project there is. "No project" is only right when there is none. */
export function composerProjectId(ids: Array<string | null | undefined>): string {
  return ids.find((id): id is string => typeof id === 'string' && id.length > 0) ?? '';
}

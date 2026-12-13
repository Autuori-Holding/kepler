import type { TeamMember, TeamMemberRole } from '../../../shared/commandCenter';
import type { BadgeTone } from '../affectui';

/** The order the roster reads in: who leads, who works, who reviews, who watches. */
export const TEAM_ROLE_ORDER: readonly TeamMemberRole[] = ['coordinator', 'worker', 'reviewer', 'monitor'];

export type RoleFilter = 'all' | TeamMemberRole;

export interface RoleCounts {
  all: number;
  coordinator: number;
  worker: number;
  reviewer: number;
  monitor: number;
}

/** A role the control plane may hold as free text: known ones read as a word, unknown ones as they came. */
export function roleLabel(role: string): string {
  if (!role) return 'Member';
  const known = TEAM_ROLE_ORDER.find((item) => item === role);
  if (known) return known.charAt(0).toUpperCase() + known.slice(1);
  return role.charAt(0).toUpperCase() + role.slice(1);
}

/** The badge tone each role carries: the lead in violet, workers in blue, reviewers in amber, monitors quiet. */
export function roleTone(role: string): BadgeTone {
  switch (role) {
    case 'coordinator':
      return 'purple';
    case 'worker':
      return 'info';
    case 'reviewer':
      return 'warning';
    default:
      return 'neutral';
  }
}

/** A budget in whole cents, as the control plane stores it. A missing limit is not €0.00: it means no ceiling. */
export function formatBudgetCents(cents: number | null | undefined): string {
  if (cents == null || !Number.isFinite(cents)) return 'No limit';
  const safe = Math.trunc(cents);
  const sign = safe < 0 ? '-' : '';
  const absolute = Math.abs(safe);
  const euros = Math.trunc(absolute / 100).toLocaleString('en-IE');
  const remainder = String(absolute % 100).padStart(2, '0');
  return `${sign}€${euros}.${remainder}`;
}

/** Coordinators first, then workers, reviewers and monitors; within a role, by agent id. */
export function sortMembers(members: readonly TeamMember[]): TeamMember[] {
  return [...members].sort((a, b) => {
    const rank = (role: string): number => {
      const index = TEAM_ROLE_ORDER.indexOf(role as TeamMemberRole);
      return index === -1 ? TEAM_ROLE_ORDER.length : index;
    };
    return rank(a.role) - rank(b.role) || a.agent_id.localeCompare(b.agent_id);
  });
}

/** How many members sit in each role; unknown roles count in `all` only. */
export function countByRole(members: readonly TeamMember[]): RoleCounts {
  const counts: RoleCounts = { all: members.length, coordinator: 0, worker: 0, reviewer: 0, monitor: 0 };
  for (const member of members) {
    if (TEAM_ROLE_ORDER.includes(member.role)) counts[member.role as TeamMemberRole] += 1;
  }
  return counts;
}

export function filterMembers(members: readonly TeamMember[], filter: RoleFilter): TeamMember[] {
  return filter === 'all' ? [...members] : members.filter((member) => member.role === filter);
}

/** A role filter that no longer matches anyone falls back to everyone, without rewriting the person's choice. */
export function shownFilter(filter: RoleFilter, counts: RoleCounts): RoleFilter {
  if (filter === 'all') return 'all';
  return counts[filter] > 0 ? filter : 'all';
}


/** Validates the owner-edited roster before the API sends it to the control plane. */
export function validateRosterDraft(members: readonly TeamMember[]): string | null {
  if (members.length === 0) return 'Add at least one coordinator and one worker.';
  const coordinators = members.filter((member) => member.role === 'coordinator').length;
  const workers = members.filter((member) => member.role === 'worker').length;
  const reviewers = members.filter((member) => member.role === 'reviewer').length;
  if (coordinators !== 1) return `A team needs exactly one coordinator; this roster has ${coordinators}.`;
  if (workers < 1) return 'A team needs at least one worker.';
  if (reviewers > 1) return 'A team can have at most one reviewer.';

  const seen = new Set<string>();
  for (const member of members) {
    const key = `${member.agent_id}:${member.role}`;
    if (seen.has(key)) return 'The same agent cannot hold the same role twice.';
    seen.add(key);
    if (!member.agent_id) return 'Every team member needs a registered control-plane agent.';
    if (
      member.budget_limit_cents !== null &&
      (!Number.isSafeInteger(member.budget_limit_cents) || member.budget_limit_cents < 0)
    ) {
      return 'Budgets must be non-negative integer cents or have no limit.';
    }
  }
  return null;
}

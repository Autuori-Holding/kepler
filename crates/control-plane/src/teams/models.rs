use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::agents::models::AgentRegistration;

/// The four process roles a member of a team can hold.
pub const TEAM_ROLES: [&str; 4] = ["coordinator", "worker", "reviewer", "monitor"];

/// The role the dispatch reads when an order names no `agent_id`.
pub const DEFAULT_WORKER_ROLE: &str = "worker";

/// The role the cold review reads.
pub const REVIEWER_ROLE: &str = "reviewer";

/// A project's team. One per project, created with the project.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ProjectTeam {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub project_id: Uuid,
    pub current_version: i32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// One immutable version of a roster. A change writes the next version, never edits this one.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TeamVersion {
    pub id: Uuid,
    pub team_id: Uuid,
    pub version: i32,
    pub note: String,
    pub created_at: DateTime<Utc>,
}

/// A row of a version: which agent fills which role, optionally scoped and budgeted in cents.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TeamMember {
    pub id: Uuid,
    pub team_version_id: Uuid,
    pub agent_id: Uuid,
    pub role: String,
    pub vertical: Option<String>,
    pub budget_limit_cents: Option<i64>,
    pub created_at: DateTime<Utc>,
}

/// The team as the API returns it: the team, its current version and that version's roster.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct TeamView {
    pub team: ProjectTeam,
    pub current_version: Option<TeamVersion>,
    pub members: Vec<TeamMember>,
    /// Enabled agents the organization may put on this project's roster: organization-wide
    /// agents together with agents scoped to this project, deduplicated by id.
    pub available_agents: Vec<AgentRegistration>,
}

/// One member as a client proposes it. No id: the version owns the ids.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
pub struct TeamMemberPayload {
    pub agent_id: Uuid,
    pub role: String,
    #[serde(default)]
    pub vertical: Option<String>,
    #[serde(default)]
    pub budget_limit_cents: Option<i64>,
}

/// A roster change: the whole new membership and a note for the version.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
pub struct UpdateTeamPayload {
    pub members: Vec<TeamMemberPayload>,
    #[serde(default)]
    pub note: String,
}

/// Refuses a roster that cannot run a project. The rules are the ones the owner stated:
/// one coordinator accountable, at least one worker, at most one reviewer.
pub fn validate_roster(members: &[TeamMemberPayload]) -> Result<(), String> {
    if members.is_empty() {
        return Err(
            "A team needs at least one member: exactly one coordinator and one worker.".to_string(),
        );
    }

    let mut coordinators = 0usize;
    let mut workers = 0usize;
    let mut reviewers = 0usize;
    let mut seen: Vec<(Uuid, &str)> = Vec::with_capacity(members.len());

    for member in members {
        let role = member.role.trim();
        if !TEAM_ROLES.contains(&role) {
            return Err(format!(
                "Unknown role \"{}\": use one of {}.",
                member.role,
                TEAM_ROLES.join(", ")
            ));
        }
        match role {
            "coordinator" => coordinators += 1,
            "worker" => workers += 1,
            "reviewer" => reviewers += 1,
            _ => {}
        }
        if seen
            .iter()
            .any(|(agent_id, seen_role)| *agent_id == member.agent_id && *seen_role == role)
        {
            return Err(format!(
                "Agent {} appears twice with the role \"{role}\" in the same version.",
                member.agent_id
            ));
        }
        seen.push((member.agent_id, role));
        if let Some(cents) = member.budget_limit_cents {
            if cents < 0 {
                return Err(format!(
                    "The budget of agent {} is {cents} cents; a budget cannot be negative.",
                    member.agent_id
                ));
            }
        }
    }

    if coordinators != 1 {
        return Err(format!(
            "A team needs exactly one coordinator; this roster has {coordinators}."
        ));
    }
    if workers == 0 {
        return Err("A team needs at least one worker.".to_string());
    }
    if reviewers > 1 {
        return Err(format!(
            "A team has at most one reviewer; this roster has {reviewers}."
        ));
    }
    Ok(())
}

/// The next version number a roster change writes. A version is never rewritten in place.
pub fn next_version(current: i32) -> i32 {
    current.saturating_add(1)
}

/// The member an order names by agent id. First match wins; a member cannot be duplicated in role,
/// but one agent may hold two roles in the same version.
pub fn pick_member(members: &[TeamMember], agent_id: Uuid) -> Option<&TeamMember> {
    members.iter().find(|member| member.agent_id == agent_id)
}

/// The first member with the given role, in insertion order.
pub fn pick_role<'a>(members: &'a [TeamMember], role: &str) -> Option<&'a TeamMember> {
    let role = role.trim();
    members.iter().find(|member| member.role == role)
}

/// Refuses a roster whose reviewer uses the same configured model as a worker. Agents with no
/// configured model keep the existing fallback resolution, so they do not trigger a false clash.
pub fn validate_reviewer_model_separation(
    members: &[TeamMemberPayload],
    agents: &[AgentRegistration],
) -> Result<(), String> {
    let model_of = |agent_id: Uuid| -> Option<String> {
        agents
            .iter()
            .find(|agent| agent.id == agent_id)
            .and_then(|agent| agent.model.as_deref())
            .map(|model| model.trim().to_ascii_lowercase())
            .filter(|model| !model.is_empty())
    };
    let reviewer = members
        .iter()
        .find(|member| member.role.trim() == REVIEWER_ROLE)
        .and_then(|member| model_of(member.agent_id));
    let Some(reviewer_model) = reviewer else {
        return Ok(());
    };
    for member in members {
        let role = member.role.trim();
        if role != "worker" && role != "coordinator" {
            continue;
        }
        if model_of(member.agent_id).as_deref() == Some(reviewer_model.as_str()) {
            return Err(format!(
                "The reviewer cannot use the writer's model \"{reviewer_model}\"; choose a reviewer on a different model or provider."
            ));
        }
    }
    Ok(())
}

/// The reviewer of a version, if the roster has one. `None` means the caller falls back to
/// `KEPLER_REVIEW_MODEL`, exactly as before teams existed.
pub fn reviewer_member(members: &[TeamMember]) -> Option<&TeamMember> {
    pick_role(members, REVIEWER_ROLE)
}

/// The member that runs an order: the one it names, otherwise the first with the order's role
/// (or a worker). `None` means the caller falls back to the `runtime/model` string.
pub fn member_for_order<'a>(
    members: &'a [TeamMember],
    order: &OrderRef<'_>,
) -> Option<&'a TeamMember> {
    if let Some(agent_id) = order.agent_id {
        return pick_member(members, agent_id);
    }
    // The reviewer and the monitor never write: a vertical only picks among the workers.
    let role = order.role.unwrap_or(DEFAULT_WORKER_ROLE);
    order
        .vertical
        .and_then(|vertical| {
            members
                .iter()
                .find(|m| m.role == role && m.vertical.as_deref() == Some(vertical))
        })
        .or_else(|| pick_role(members, role))
}

/// The parts of an order the team cares about, so the lookups above stay pure and testable.
#[derive(Debug, Clone, Copy, Default)]
pub struct OrderRef<'a> {
    pub agent_id: Option<Uuid>,
    pub role: Option<&'a str>,
    pub vertical: Option<&'a str>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(agent_id: Uuid, role: &str, cents: Option<i64>) -> TeamMember {
        TeamMember {
            id: Uuid::new_v4(),
            team_version_id: Uuid::new_v4(),
            agent_id,
            role: role.to_string(),
            vertical: None,
            budget_limit_cents: cents,
            created_at: Utc::now(),
        }
    }

    fn payload(agent_id: Uuid, role: &str, cents: Option<i64>) -> TeamMemberPayload {
        TeamMemberPayload {
            agent_id,
            role: role.to_string(),
            vertical: None,
            budget_limit_cents: cents,
        }
    }

    #[test]
    fn the_seeded_vertical_roster_shape_is_a_valid_team() {
        // Mirrors state.rs::vertical_roster: one coordinator (the Orchestrator) plus the 12
        // verticals' own roles. Built here from the roles constant directly, so a change to
        // VERTICAL_AGENTS that breaks validate_roster's rules (two reviewers, no coordinator)
        // fails this test before it ever reaches a running server.
        let mut roster = vec![payload(Uuid::new_v4(), "coordinator", None)];
        for (_slug, _name, role) in crate::agents::VERTICAL_AGENTS {
            roster.push(payload(Uuid::new_v4(), role, Some(5_000)));
        }
        assert!(validate_roster(&roster).is_ok());
    }

    #[test]
    fn cents_are_integers_not_floats() {
        assert_eq!(std::mem::size_of::<i64>(), 8);
        let paid = payload(Uuid::new_v4(), "worker", Some(12_500));
        assert_eq!(paid.budget_limit_cents, Some(12_500));
        let roster = vec![payload(Uuid::new_v4(), "coordinator", None), paid];
        assert!(validate_roster(&roster).is_ok());
    }

    #[test]
    fn a_negative_budget_is_refused() {
        let roster = vec![
            payload(Uuid::new_v4(), "coordinator", None),
            payload(Uuid::new_v4(), "worker", Some(-1)),
        ];
        assert!(validate_roster(&roster).unwrap_err().contains("negative"));
    }

    #[test]
    fn two_coordinators_are_refused() {
        let roster = vec![
            payload(Uuid::new_v4(), "coordinator", None),
            payload(Uuid::new_v4(), "coordinator", None),
            payload(Uuid::new_v4(), "worker", None),
        ];
        assert!(validate_roster(&roster)
            .unwrap_err()
            .contains("exactly one coordinator"));
    }

    #[test]
    fn no_coordinator_no_worker_two_reviewers_and_duplicates_are_refused() {
        assert!(validate_roster(&[]).is_err());
        assert!(validate_roster(&[payload(Uuid::new_v4(), "worker", None)]).is_err());

        let two_reviewers = vec![
            payload(Uuid::new_v4(), "coordinator", None),
            payload(Uuid::new_v4(), "worker", None),
            payload(Uuid::new_v4(), "reviewer", None),
            payload(Uuid::new_v4(), "reviewer", None),
        ];
        assert!(validate_roster(&two_reviewers)
            .unwrap_err()
            .contains("at most one reviewer"));

        let agent = Uuid::new_v4();
        let duplicate = vec![
            payload(Uuid::new_v4(), "coordinator", None),
            payload(agent, "worker", None),
            payload(agent, "worker", None),
        ];
        assert!(validate_roster(&duplicate).unwrap_err().contains("twice"));

        let unknown_role = vec![
            payload(Uuid::new_v4(), "coordinator", None),
            payload(Uuid::new_v4(), "worker", None),
            payload(Uuid::new_v4(), "boss", None),
        ];
        assert!(validate_roster(&unknown_role)
            .unwrap_err()
            .contains("Unknown role"));
    }

    #[test]
    fn a_roster_change_writes_the_next_version_and_keeps_the_old_one() {
        // The store writes `next_version(current)`; the version it read is what the run pinned.
        assert_eq!(next_version(1), 2);
        assert_eq!(next_version(2), 3);
        assert_ne!(next_version(1), 1, "version 1 is never rewritten in place");
    }

    #[test]
    fn resolve_member_picks_the_agent_the_order_named() {
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let members = vec![
            member(first, "worker", None),
            member(second, "worker", None),
            member(second, "reviewer", None),
        ];

        assert_eq!(pick_member(&members, first).unwrap().agent_id, first);
        assert_eq!(pick_member(&members, second).unwrap().agent_id, second);
        assert!(pick_member(&members, Uuid::new_v4()).is_none());
        assert_eq!(pick_role(&members, "worker").unwrap().agent_id, first);
        assert_eq!(pick_role(&members, "reviewer").unwrap().agent_id, second);
        assert!(pick_role(&members, "monitor").is_none());
    }

    #[test]
    fn member_for_order_prefers_the_named_agent_then_the_role() {
        let coordinator = Uuid::new_v4();
        let worker = Uuid::new_v4();
        let members = vec![
            member(coordinator, "coordinator", None),
            member(worker, "worker", None),
        ];

        let named = OrderRef {
            agent_id: Some(coordinator),
            role: None,
            vertical: None,
        };
        assert_eq!(
            member_for_order(&members, &named).unwrap().agent_id,
            coordinator,
            "an order that names an agent gets that agent"
        );

        let by_role = OrderRef {
            agent_id: None,
            role: Some("worker"),
            vertical: None,
        };
        assert_eq!(
            member_for_order(&members, &by_role).unwrap().agent_id,
            worker
        );

        let default_role = OrderRef {
            agent_id: None,
            role: None,
            vertical: None,
        };
        assert_eq!(
            member_for_order(&members, &default_role).unwrap().agent_id,
            worker,
            "without a role the first worker runs the order"
        );
    }

    #[test]
    fn reviewer_resolution_falls_back_when_no_reviewer_role_exists() {
        let members = vec![
            member(Uuid::new_v4(), "coordinator", None),
            member(Uuid::new_v4(), "worker", None),
        ];
        assert!(
            reviewer_member(&members).is_none(),
            "no reviewer role means the caller uses KEPLER_REVIEW_MODEL"
        );

        let with_reviewer = vec![
            members[0].clone(),
            members[1].clone(),
            member(Uuid::new_v4(), "reviewer", None),
        ];
        assert_eq!(reviewer_member(&with_reviewer).unwrap().role, "reviewer");
    }

    #[test]
    fn an_order_goes_to_the_worker_of_its_vertical() {
        let generalist = member(Uuid::new_v4(), "worker", None);
        let mut frontend = member(Uuid::new_v4(), "worker", None);
        frontend.vertical = Some("v03-frontend".to_string());
        let members = vec![generalist.clone(), frontend.clone()];
        let pick = |vertical| {
            member_for_order(
                &members,
                &OrderRef {
                    vertical,
                    ..OrderRef::default()
                },
            )
            .map(|m| m.agent_id)
        };
        assert_eq!(pick(Some("v03-frontend")), Some(frontend.agent_id));
        assert_eq!(pick(Some("v06-database")), Some(generalist.agent_id));
        assert_eq!(pick(None), Some(generalist.agent_id));
    }

    #[test]
    fn reviewer_must_use_a_different_model_from_writers() {
        let worker = Uuid::new_v4();
        let reviewer = Uuid::new_v4();
        let agents = vec![
            AgentRegistration {
                id: worker,
                organization_id: Uuid::new_v4(),
                project_id: None,
                name: "worker".into(),
                slug: None,
                system_prompt: String::new(),
                runtime: "opencode".into(),
                command: "opencode".into(),
                args: vec![],
                env: Default::default(),
                allowed_tools: vec![],
                disallowed_tools: vec![],
                model: Some("gpt-5.6-terra".into()),
                enabled: true,
                assigned_vertical_ids: vec![],
                assigned_skill_slugs: vec![],
                assigned_mcp_server_ids: vec![],
                assigned_plugin_ids: vec![],
                preferred_cli_id: None,
                max_concurrent_runs: 3,
                max_cost_per_run_usd: 10.0,
                project_permissions: vec![],
                created_at: Utc::now(),
                updated_at: Utc::now(),
            },
            AgentRegistration {
                id: reviewer,
                organization_id: Uuid::new_v4(),
                project_id: None,
                name: "reviewer".into(),
                slug: None,
                system_prompt: String::new(),
                runtime: "codex".into(),
                command: "codex".into(),
                args: vec![],
                env: Default::default(),
                allowed_tools: vec![],
                disallowed_tools: vec![],
                model: Some("gpt-5.6-terra".into()),
                enabled: true,
                assigned_vertical_ids: vec![],
                assigned_skill_slugs: vec![],
                assigned_mcp_server_ids: vec![],
                assigned_plugin_ids: vec![],
                preferred_cli_id: None,
                max_concurrent_runs: 3,
                max_cost_per_run_usd: 10.0,
                project_permissions: vec![],
                created_at: Utc::now(),
                updated_at: Utc::now(),
            },
        ];
        let members = vec![
            payload(worker, "worker", None),
            payload(reviewer, "reviewer", None),
        ];
        assert!(validate_reviewer_model_separation(&members, &agents)
            .unwrap_err()
            .contains("different model"));
    }
}

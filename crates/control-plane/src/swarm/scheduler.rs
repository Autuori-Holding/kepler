use std::collections::{HashMap, HashSet};

use thiserror::Error;
use uuid::Uuid;

use super::models::Task;

#[derive(Debug, Error)]
pub enum SchedulerError {
    #[error("task dependency {0} does not exist")]
    UnknownDependency(Uuid),
    #[error("task {0} cannot depend on itself")]
    SelfDependency(Uuid),
    #[error("task dependency graph contains a cycle")]
    CircularDependency,
    #[error("task {0} already exists")]
    DuplicateTask(Uuid),
}

pub fn validate_task_graph(existing: &[Task], candidate: &Task) -> Result<(), SchedulerError> {
    let mut ids = HashSet::new();

    for task in existing {
        if !ids.insert(task.id) {
            return Err(SchedulerError::DuplicateTask(task.id));
        }
    }

    if candidate.depends_on.contains(&candidate.id) {
        return Err(SchedulerError::SelfDependency(candidate.id));
    }

    for dependency in &candidate.depends_on {
        if !ids.contains(dependency) {
            return Err(SchedulerError::UnknownDependency(*dependency));
        }
    }

    let mut tasks = existing.to_vec();
    tasks.push(candidate.clone());

    if has_cycle(&tasks) {
        return Err(SchedulerError::CircularDependency);
    }

    Ok(())
}

pub fn ready_tasks(tasks: &[Task], max_concurrency: usize) -> Vec<Task> {
    let running_count = tasks.iter().filter(|task| task.status == "running").count();

    let available = max_concurrency.saturating_sub(running_count);

    if available == 0 {
        return Vec::new();
    }

    let task_by_id: HashMap<Uuid, &Task> = tasks.iter().map(|task| (task.id, task)).collect();

    let mut ready: Vec<&Task> = tasks
        .iter()
        .filter(|task| task.status == "pending")
        .filter(|task| {
            task.depends_on.iter().all(|dependency| {
                task_by_id
                    .get(dependency)
                    .is_some_and(|dependency| dependency.status == "done")
            })
        })
        .collect();

    ready.sort_by(|left, right| {
        right
            .priority
            .cmp(&left.priority)
            .then(left.created_at.cmp(&right.created_at))
            .then(left.id.cmp(&right.id))
    });

    ready.into_iter().take(available).cloned().collect()
}

fn has_cycle(tasks: &[Task]) -> bool {
    let graph: HashMap<Uuid, Vec<Uuid>> = tasks
        .iter()
        .map(|task| (task.id, task.depends_on.clone()))
        .collect();

    let mut state: HashMap<Uuid, VisitState> = HashMap::new();

    for task in tasks {
        if visits_cycle(task.id, &graph, &mut state) {
            return true;
        }
    }

    false
}

fn visits_cycle(
    task_id: Uuid,
    graph: &HashMap<Uuid, Vec<Uuid>>,
    state: &mut HashMap<Uuid, VisitState>,
) -> bool {
    match state.get(&task_id) {
        Some(VisitState::Visiting) => return true,
        Some(VisitState::Visited) => return false,
        None => {}
    }

    state.insert(task_id, VisitState::Visiting);

    let dependencies = graph.get(&task_id).cloned().unwrap_or_default();

    for dependency in dependencies {
        if visits_cycle(dependency, graph, state) {
            return true;
        }
    }

    state.insert(task_id, VisitState::Visited);

    false
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum VisitState {
    Visiting,
    Visited,
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{DateTime, Utc};

    fn task(id: Uuid, status: &str, priority: i32, dependencies: Vec<Uuid>) -> Task {
        Task {
            id,
            run_id: Uuid::new_v4(),
            agent: "backend".into(),
            title: "task".into(),
            status: status.into(),
            depends_on: dependencies,
            acceptance_criteria: "done".into(),
            result_summary: None,
            created_at: DateTime::<Utc>::default(),
            updated_at: DateTime::<Utc>::default(),
            priority,
            plan_not_run: status == "pending",
            code_reported_done: false,
            test_verified: false,
        }
    }

    #[test]
    fn ready_tasks_respects_dependencies() {
        let first = task(Uuid::new_v4(), "done", 0, Vec::new());
        let second = task(Uuid::new_v4(), "pending", 0, vec![first.id]);
        let third = task(Uuid::new_v4(), "pending", 0, vec![second.id]);

        let second_id = second.id;
        let ready = ready_tasks(&[first, second, third], 10);

        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].id, second_id);
    }

    #[test]
    fn ready_tasks_respects_priority() {
        let low = task(Uuid::new_v4(), "pending", 0, Vec::new());
        let high = task(Uuid::new_v4(), "pending", 10, Vec::new());

        let high_id = high.id;
        let ready = ready_tasks(&[low, high], 1);

        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].id, high_id);
    }

    #[test]
    fn ready_tasks_respects_concurrency() {
        let running = task(Uuid::new_v4(), "running", 0, Vec::new());
        let pending = task(Uuid::new_v4(), "pending", 0, Vec::new());

        let ready = ready_tasks(&[running, pending], 1);

        assert!(ready.is_empty());
    }

    #[test]
    fn rejects_unknown_dependency() {
        let dependency = Uuid::new_v4();
        let candidate = task(Uuid::new_v4(), "pending", 0, vec![dependency]);

        let result = validate_task_graph(&[], &candidate);

        assert!(matches!(result, Err(SchedulerError::UnknownDependency(_))));
    }

    #[test]
    fn rejects_self_dependency() {
        let id = Uuid::new_v4();
        let candidate = task(id, "pending", 0, vec![id]);

        let result = validate_task_graph(&[], &candidate);

        assert!(matches!(result, Err(SchedulerError::SelfDependency(_))));
    }

    #[test]
    fn rejects_circular_dependency() {
        let first = task(Uuid::new_v4(), "pending", 0, Vec::new());
        let second = task(Uuid::new_v4(), "pending", 0, vec![first.id]);
        let candidate = task(first.id, "pending", 0, vec![second.id]);

        let result = validate_task_graph(&[first, second], &candidate);

        assert!(matches!(result, Err(SchedulerError::CircularDependency)));
    }
}

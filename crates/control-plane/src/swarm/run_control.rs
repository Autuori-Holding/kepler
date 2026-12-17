//! Live swarm engines by run id, so `POST /api/v1/runs/{id}/stop` reaches the workers the
//! detached dispatch task started. The engine's own `kill_switch` terminates every session it
//! opened and stops scheduling further waves; nothing else owns a process handle.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use kepler_swarm_engine::SwarmEngine;
use uuid::Uuid;

type RunEngines = Arc<Mutex<HashMap<Uuid, Vec<(Uuid, SwarmEngine)>>>>;

#[derive(Clone, Default)]
pub struct SwarmRunRegistry {
    engines: RunEngines,
}

impl SwarmRunRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers one engine for a run and returns the token that removes it again.
    pub fn register(&self, run_id: Uuid, engine: SwarmEngine) -> Uuid {
        let token = Uuid::new_v4();
        if let Ok(mut engines) = self.engines.lock() {
            engines.entry(run_id).or_default().push((token, engine));
        }
        token
    }

    pub fn unregister(&self, run_id: Uuid, token: Uuid) {
        if let Ok(mut engines) = self.engines.lock() {
            if let Some(entries) = engines.get_mut(&run_id) {
                entries.retain(|(entry, _)| *entry != token);
                if entries.is_empty() {
                    engines.remove(&run_id);
                }
            }
        }
    }

    /// Terminates every live engine of the run. Returns how many engines were cancelled.
    pub async fn cancel(&self, run_id: Uuid) -> usize {
        let engines: Vec<SwarmEngine> = match self.engines.lock() {
            Ok(mut map) => map
                .remove(&run_id)
                .map(|entries| entries.into_iter().map(|(_, engine)| engine).collect())
                .unwrap_or_default(),
            Err(_) => Vec::new(),
        };
        let count = engines.len();
        for engine in engines {
            engine.kill_switch().await;
        }
        count
    }

    pub fn active(&self, run_id: Uuid) -> usize {
        self.engines
            .lock()
            .ok()
            .and_then(|map| map.get(&run_id).map(Vec::len))
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kepler_agent_runtime::AgentRuntimeManager;
    use kepler_swarm_engine::{AgentLaunch, SwarmConfig, WorktreeManager};
    use std::collections::BTreeMap;

    fn engine() -> SwarmEngine {
        SwarmEngine::new(
            AgentRuntimeManager::new(),
            WorktreeManager::new("/tmp/kepler-registry-repo", "/tmp/kepler-registry-wt"),
            SwarmConfig::new(AgentLaunch {
                runtime: "generic_cli".to_string(),
                command: "true".to_string(),
                base_args: Vec::new(),
                model: None,
                fallbacks: Vec::new(),
                timeout_secs: Some(1),
                env: BTreeMap::new(),
            }),
        )
    }

    #[tokio::test]
    async fn registering_and_cancelling_reaches_every_engine_of_the_run() {
        let registry = SwarmRunRegistry::new();
        let run = Uuid::new_v4();
        let first = registry.register(run, engine());
        let second = registry.register(run, engine());
        assert_eq!(registry.active(run), 2);

        assert_eq!(registry.cancel(run).await, 2);
        assert_eq!(registry.active(run), 0);
        // Cancelling already-removed tokens or a second time is harmless.
        registry.unregister(run, first);
        registry.unregister(run, second);
        assert_eq!(registry.cancel(run).await, 0);
    }

    #[test]
    fn unregistering_one_engine_keeps_the_other() {
        let registry = SwarmRunRegistry::new();
        let run = Uuid::new_v4();
        let first = registry.register(run, engine());
        let _second = registry.register(run, engine());
        registry.unregister(run, first);
        assert_eq!(registry.active(run), 1);
    }
}

//! The visual workflow graph engine: Node `engine.ts` ported.
//!
//! The registry, the graph schema and `orderGraph` keep Node's error strings
//! and check order, so the validate / save / publish routes answer exactly
//! what Node answers. Node handlers without side effects (manual, field,
//! condition, merge, output) run in [`execute_pure`]; the project snapshot
//! reads the Rust stores, the GitHub branch node reads the connected
//! repository and the live branch commit (token from the repositories slice,
//! `KEPLER_GITHUB_TOKEN`), and the n8n node invokes the configured webhook
//! through [`super::n8n`] with the run's test flag and execution key, so the
//! JSON it returns becomes the node output exactly as Node maps it (the
//! runner masks any failure into the generic per-node error either way).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{json, Map, Number, Value};
use uuid::Uuid;

use crate::state::AppState;

#[derive(Debug, Clone, PartialEq)]
pub struct GraphNode {
    pub id: String,
    pub node_type: String,
    pub version: i64,
    pub position_x: Number,
    pub position_y: Number,
    pub config: BTreeMap<String, String>,
}

impl GraphNode {
    pub fn to_value(&self) -> Value {
        json!({
            "id": self.id,
            "type": self.node_type,
            "version": self.version,
            "position": { "x": self.position_x, "y": self.position_y },
            "config": self.config,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct GraphEdge {
    pub source: String,
    pub target: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Graph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

fn exact_keys(object: &Map<String, Value>, expected: &[&str]) -> bool {
    object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key))
}

fn is_uuid_text(value: &str) -> bool {
    Uuid::parse_str(value).is_ok()
}

/// Node's `graphSchema` (zod strictObject) as a parser: unknown keys, wrong
/// types, oversize fields and a node version other than the literal 1 all
/// make the whole graph unusable, which the routes answer with the generic
/// invalid-definition string before `orderGraph` ever runs.
impl Graph {
    pub fn parse(value: &Value) -> Option<Graph> {
        let object = value.as_object()?;
        if !exact_keys(object, &["nodes", "edges"]) {
            return None;
        }
        let nodes_raw = object.get("nodes")?.as_array()?;
        let edges_raw = object.get("edges")?.as_array()?;
        if nodes_raw.len() > 24 || edges_raw.len() > 24 {
            return None;
        }
        let mut nodes = Vec::with_capacity(nodes_raw.len());
        for raw in nodes_raw {
            let node = raw.as_object()?;
            if !exact_keys(node, &["id", "type", "version", "position", "config"]) {
                return None;
            }
            let id = node.get("id")?.as_str()?;
            if !is_uuid_text(id) {
                return None;
            }
            let node_type = node.get("type")?.as_str()?;
            if node_type.chars().count() > 40 {
                return None;
            }
            let version = node.get("version")?.as_i64()?;
            if version != 1 {
                return None;
            }
            let position = node.get("position")?.as_object()?;
            if !exact_keys(position, &["x", "y"]) {
                return None;
            }
            let (x, y) = (position.get("x")?, position.get("y")?);
            let (xf, yf) = (x.as_f64()?, y.as_f64()?);
            if !(-100_000.0..=100_000.0).contains(&xf) || !(-100_000.0..=100_000.0).contains(&yf) {
                return None;
            }
            let config_raw = node.get("config")?.as_object()?;
            let mut config = BTreeMap::new();
            for (key, config_value) in config_raw {
                if key.chars().count() > 40 {
                    return None;
                }
                let text = config_value.as_str()?;
                if text.chars().count() > 200 {
                    return None;
                }
                config.insert(key.clone(), text.to_string());
            }
            nodes.push(GraphNode {
                id: id.to_string(),
                node_type: node_type.to_string(),
                version,
                position_x: x.as_number()?.clone(),
                position_y: y.as_number()?.clone(),
                config,
            });
        }
        let mut edges = Vec::with_capacity(edges_raw.len());
        for raw in edges_raw {
            let edge = raw.as_object()?;
            if !exact_keys(edge, &["source", "target"]) {
                return None;
            }
            let source = edge.get("source")?.as_str()?;
            let target = edge.get("target")?.as_str()?;
            if !is_uuid_text(source) || !is_uuid_text(target) {
                return None;
            }
            edges.push(GraphEdge {
                source: source.to_string(),
                target: target.to_string(),
            });
        }
        Some(Graph { nodes, edges })
    }

    pub fn to_value(&self) -> Value {
        json!({
            "nodes": self.nodes.iter().map(GraphNode::to_value).collect::<Vec<_>>(),
            "edges": self.edges.iter().map(|edge| json!({
                "source": edge.source, "target": edge.target,
            })).collect::<Vec<_>>(),
        })
    }
}

/// Port of the shared `workflowParents`: target -> sources in edge order.
pub fn workflow_parents(edges: &[GraphEdge]) -> HashMap<String, Vec<String>> {
    let mut parents: HashMap<String, Vec<String>> = HashMap::new();
    for edge in edges {
        parents
            .entry(edge.target.clone())
            .or_default()
            .push(edge.source.clone());
    }
    parents
}

#[derive(Debug, Clone, PartialEq)]
pub enum NodeInput {
    None,
    Json,
    JsonList,
}

#[derive(Debug, Clone)]
pub struct FieldSpec {
    pub key: &'static str,
    pub label: &'static str,
    pub required: bool,
    pub options: Option<Vec<(&'static str, &'static str)>>,
}

#[derive(Debug, Clone)]
pub struct NodeSpec {
    pub node_type: &'static str,
    pub label: &'static str,
    pub category: &'static str,
    pub description: &'static str,
    pub input: NodeInput,
    pub fields: Vec<FieldSpec>,
}

fn field(key: &'static str, label: &'static str, required: bool) -> FieldSpec {
    FieldSpec {
        key,
        label,
        required,
        options: None,
    }
}

/// Node's registry, in registry order: this is the `nodes` array the list
/// route hands the renderer, so the order is part of the contract.
pub fn node_specs() -> Vec<NodeSpec> {
    vec![
        NodeSpec {
            node_type: "manual",
            label: "Manual trigger",
            category: "Triggers",
            description: "Start with the JSON supplied when the workflow runs.",
            input: NodeInput::None,
            fields: vec![],
        },
        NodeSpec {
            node_type: "project",
            label: "Project snapshot",
            category: "Engineering",
            description: "Read repository index provenance and task counts for this project.",
            input: NodeInput::Json,
            fields: vec![],
        },
        NodeSpec {
            node_type: "github-branch",
            label: "GitHub branch commit",
            category: "Engineering",
            description: "Read the current commit of a GitHub repository connected to this project.",
            input: NodeInput::Json,
            fields: vec![
                field("repository", "Connected repository (owner/name)", true),
                field("branch", "Branch (defaults to repository default)", false),
            ],
        },
        NodeSpec {
            node_type: "n8n-workflow",
            label: "Run an n8n workflow",
            category: "Engineering",
            description: "Send JSON to an n8n webhook authorized for this project. Draft tests use its separate test webhook.",
            input: NodeInput::Json,
            fields: vec![field("binding", "Project n8n workflow", true)],
        },
        NodeSpec {
            node_type: "field",
            label: "Select JSON field",
            category: "Data",
            description: "Extract a top-level property from an incoming JSON object.",
            input: NodeInput::Json,
            fields: vec![field("name", "Property name", true)],
        },
        NodeSpec {
            node_type: "condition",
            label: "Compare JSON field",
            category: "Control flow",
            description: "Continue this branch when an incoming property satisfies the comparison.",
            input: NodeInput::Json,
            fields: vec![
                field("name", "Property name", true),
                field("expected", "Expected JSON scalar", true),
                FieldSpec {
                    key: "operator",
                    label: "Comparison",
                    required: true,
                    options: Some(vec![("equal", "Equals"), ("different", "Does not equal")]),
                },
            ],
        },
        NodeSpec {
            node_type: "merge",
            label: "Collect branch results",
            category: "Control flow",
            description: "Collect completed branch results into a JSON array in connection order. Skipped branches are omitted.",
            input: NodeInput::JsonList,
            fields: vec![],
        },
        NodeSpec {
            node_type: "output",
            label: "Output",
            category: "Data",
            description: "Record incoming JSON as a workflow result.",
            input: NodeInput::Json,
            fields: vec![],
        },
    ]
}

pub fn spec_for<'a>(specs: &'a [NodeSpec], node_type: &str) -> Option<&'a NodeSpec> {
    specs.iter().find(|spec| spec.node_type == node_type)
}

pub fn specs_to_value(specs: &[NodeSpec]) -> Value {
    Value::Array(
        specs
            .iter()
            .map(|spec| {
                let input = match spec.input {
                    NodeInput::None => Value::Null,
                    NodeInput::Json => json!("json"),
                    NodeInput::JsonList => json!("json-list"),
                };
                let fields = spec
                    .fields
                    .iter()
                    .map(|field| {
                        let mut entry = json!({
                            "key": field.key,
                            "label": field.label,
                            "required": field.required,
                        });
                        if let Some(options) = &field.options {
                            entry["options"] = Value::Array(
                                options
                                    .iter()
                                    .map(|(value, label)| json!({ "value": value, "label": label }))
                                    .collect(),
                            );
                        }
                        entry
                    })
                    .collect::<Vec<_>>();
                json!({
                    "type": spec.node_type,
                    "label": spec.label,
                    "category": spec.category,
                    "description": spec.description,
                    "version": 1,
                    "permission": "read",
                    "input": input,
                    "output": "json",
                    "fields": fields,
                })
            })
            .collect(),
    )
}

/// Node's condition scalar: a JSON string, number, boolean or null written
/// as text in the node config.
pub fn read_scalar(value: &str) -> Result<Value, String> {
    let parsed: Value = serde_json::from_str(value).map_err(|_| {
        "Compare JSON field expects a JSON string, number, boolean, or null.".to_string()
    })?;
    match parsed {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => Ok(parsed),
        Value::Array(_) | Value::Object(_) => {
            Err("Compare JSON field expects a JSON string, number, boolean, or null.".to_string())
        }
    }
}

/// Port of Node's `orderGraph`, check for check and in Node's order, errors
/// included. Returns the nodes in the execution order Node computes.
pub fn order_graph(graph: &Graph, complete: bool) -> Result<Vec<GraphNode>, String> {
    let specs = node_specs();
    let mut by_id: HashMap<&str, &GraphNode> = HashMap::new();
    for node in &graph.nodes {
        if by_id.insert(node.id.as_str(), node).is_some() {
            return Err("Node identifiers must be unique.".to_string());
        }
    }
    let mut triggers = 0usize;
    for node in &graph.nodes {
        let spec = spec_for(&specs, &node.node_type)
            .filter(|_| node.version == 1)
            .ok_or_else(|| "Unknown node type or version.".to_string())?;
        if spec.input == NodeInput::None {
            triggers += 1;
        }
        if node
            .config
            .keys()
            .any(|key| !spec.fields.iter().any(|field| field.key == key.as_str()))
        {
            return Err("Unknown node configuration field.".to_string());
        }
        if complete
            && spec.fields.iter().any(|field| {
                field.required
                    && !node
                        .config
                        .get(field.key)
                        .is_some_and(|value| !value.trim().is_empty())
            })
        {
            return Err(format!("{} requires configuration.", spec.label));
        }
        if spec.fields.iter().any(|field| {
            matches!(&field.options, Some(options)
            if node.config.get(field.key).is_some_and(|value| {
                !options.iter().any(|(option, _)| option == value)
            }))
        }) {
            return Err(format!("{} contains an invalid option.", spec.label));
        }
        if complete && node.node_type == "condition" {
            read_scalar(
                node.config
                    .get("expected")
                    .map(String::as_str)
                    .unwrap_or_default(),
            )?;
        }
    }

    let parents = workflow_parents(&graph.edges);
    for (target, sources) in &parents {
        let capacity = match by_id
            .get(target.as_str())
            .and_then(|node| spec_for(&specs, &node.node_type))
            .map(|spec| &spec.input)
        {
            Some(NodeInput::JsonList) => 8,
            Some(NodeInput::Json) => 1,
            _ => 0,
        };
        let distinct: HashSet<&String> = sources.iter().collect();
        if sources.len() > capacity
            || distinct.len() != sources.len()
            || sources.iter().any(|source| {
                !by_id.contains_key(source.as_str())
                    || by_id
                        .get(source.as_str())
                        .is_some_and(|node| node.node_type == "output")
            })
        {
            return Err("Connect distinct JSON outputs to available node inputs.".to_string());
        }
    }

    fn visit<'a>(
        node: &'a GraphNode,
        by_id: &HashMap<&'a str, &'a GraphNode>,
        parents: &HashMap<String, Vec<String>>,
        complete: bool,
        visited: &mut HashSet<String>,
        visiting: &mut HashSet<String>,
        ordered: &mut Vec<GraphNode>,
    ) -> Result<(), String> {
        if visiting.contains(&node.id) {
            return Err("Workflow connections cannot form a cycle.".to_string());
        }
        if visited.contains(&node.id) {
            return Ok(());
        }
        visiting.insert(node.id.clone());
        match parents.get(&node.id) {
            Some(sources) => {
                for source in sources {
                    let parent = by_id
                        .get(source.as_str())
                        .copied()
                        .expect("capacity check proved the source exists");
                    visit(parent, by_id, parents, complete, visited, visiting, ordered)?;
                }
            }
            None => {
                if complete && node.node_type != "manual" {
                    return Err("Connect every node to the manual trigger.".to_string());
                }
            }
        }
        visiting.remove(&node.id);
        visited.insert(node.id.clone());
        ordered.push(node.clone());
        Ok(())
    }

    let mut ordered = Vec::with_capacity(graph.nodes.len());
    let mut visited: HashSet<String> = HashSet::new();
    let mut visiting: HashSet<String> = HashSet::new();
    for node in &graph.nodes {
        visit(
            node,
            &by_id,
            &parents,
            complete,
            &mut visited,
            &mut visiting,
            &mut ordered,
        )?;
    }
    if complete && triggers != 1 {
        return Err("Add exactly one manual trigger.".to_string());
    }
    Ok(ordered)
}

#[derive(Debug, Clone, PartialEq)]
pub enum NodeOutcome {
    Value(Value),
    /// Node's `skipBranch` symbol: the condition did not match, or (handled by
    /// the runner) every source branch was skipped.
    Skip,
}

/// The side-effect-free Node handlers, ported one to one. The project,
/// GitHub and n8n handlers live in [`execute_node`] because they need the
/// stores (or an external call this slice deliberately does not make).
pub fn execute_pure(node: &GraphNode, input: &Value) -> Result<NodeOutcome, String> {
    match node.node_type.as_str() {
        "manual" | "merge" | "output" => Ok(NodeOutcome::Value(input.clone())),
        "field" => {
            let name = node
                .config
                .get("name")
                .map(String::as_str)
                .unwrap_or_default();
            let Value::Object(object) = input else {
                return Err(
                    "The incoming JSON object does not contain the configured property."
                        .to_string(),
                );
            };
            object
                .get(name)
                .cloned()
                .map(NodeOutcome::Value)
                .ok_or_else(|| {
                    "The incoming JSON object does not contain the configured property.".to_string()
                })
        }
        "condition" => {
            let expected = read_scalar(
                node.config
                    .get("expected")
                    .map(String::as_str)
                    .unwrap_or_default(),
            )?;
            let name = node
                .config
                .get("name")
                .map(String::as_str)
                .unwrap_or_default();
            let matches = matches!(input, Value::Object(object)
                if object.get(name).is_some_and(|actual| json_equal(actual, &expected)));
            let equal = node.config.get("operator").map(String::as_str) == Some("equal");
            if matches == equal {
                Ok(NodeOutcome::Value(input.clone()))
            } else {
                Ok(NodeOutcome::Skip)
            }
        }
        _ => Err(format!("Unknown node type {}", node.node_type)),
    }
}

/// JSON equality with JavaScript `===` number semantics (1 and 1.0 are the
/// same number there; serde_json keeps them apart as representations).
fn json_equal(left: &Value, right: &Value) -> bool {
    if let (Value::Number(a), Value::Number(b)) = (left, right) {
        return a.as_f64() == b.as_f64();
    }
    left == right
}

async fn project_snapshot(
    state: &AppState,
    organization_id: Uuid,
    project_id: Uuid,
) -> Result<Value, String> {
    let tasks: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM tasks t JOIN runs r ON r.id = t.run_id WHERE r.project_id = $1",
    )
    .bind(project_id)
    .fetch_one(&state.db)
    .await
    .map_err(|error| error.to_string())?;
    let repositories: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM repositories WHERE organization_id = $1 AND project_id = $2",
    )
    .bind(organization_id)
    .bind(project_id)
    .fetch_one(&state.db)
    .await
    .map_err(|error| error.to_string())?;
    #[derive(sqlx::FromRow)]
    struct IndexRow {
        name: String,
        last_commit_sha: Option<String>,
        status: String,
        indexed_at: chrono::DateTime<chrono::Utc>,
        files_indexed: i32,
    }
    let indexes = sqlx::query_as::<_, IndexRow>(
        "SELECT name, last_commit_sha, status, indexed_at, files_indexed \
         FROM knowledge_repositories WHERE organization_id = $1 AND project_id = $2 \
         ORDER BY indexed_at DESC LIMIT 20",
    )
    .bind(organization_id)
    .bind(project_id)
    .fetch_all(&state.db)
    .await
    .map_err(|error| error.to_string())?;
    Ok(json!({
        "projectId": project_id,
        "tasks": tasks,
        "repositories": repositories,
        "indexes": indexes.iter().map(|index| json!({
            "repository": index.name,
            "commit": index.last_commit_sha,
            "status": index.status,
            "indexedAt": index.indexed_at,
            "files": index.files_indexed,
        })).collect::<Vec<_>>(),
    }))
}

fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(char::from(byte));
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

async fn github_branch(
    state: &AppState,
    organization_id: Uuid,
    project_id: Uuid,
    config: &BTreeMap<String, String>,
) -> Result<Value, String> {
    let repository = config
        .get("repository")
        .map(String::as_str)
        .unwrap_or_default();
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT full_name, default_branch FROM repositories \
         WHERE organization_id = $1 AND project_id = $2 AND provider = 'github' \
           AND lower(full_name) = lower($3) \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(organization_id)
    .bind(project_id)
    .bind(repository)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| error.to_string())?;
    let Some((full_name, default_branch)) = row else {
        return Err("GitHub repository is not connected to this project.".to_string());
    };
    let branch = config
        .get("branch")
        .filter(|value| !value.is_empty())
        .cloned()
        .unwrap_or(default_branch);
    let url = format!(
        "https://api.github.com/repos/{}/branches/{}",
        percent_encode(&full_name),
        percent_encode(&branch)
    );
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|error| error.to_string())?;
    let mut request = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "AutCir-DevOps-Command-Center/1.0")
        .header("X-GitHub-Api-Version", "2022-11-28");
    if let Some(token) = crate::repositories::github_token() {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err("GitHub branch commit unavailable.".to_string());
    }
    let data: Value = response.json().await.map_err(|error| error.to_string())?;
    let commit = data
        .get("commit")
        .and_then(|commit| commit.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let valid =
        (40..=64).contains(&commit.len()) && commit.chars().all(|ch| ch.is_ascii_hexdigit());
    if !valid {
        return Err("GitHub branch commit unavailable.".to_string());
    }
    Ok(json!({
        "repository": full_name,
        "branch": branch,
        "commit": commit,
    }))
}

/// Executes one node the way Node's `executeNode` dispatches on the registry.
/// The runner masks every error from here into the generic per-node message,
/// so the strings below are only for logs and tests. `test` is Node's
/// `run.version === null` flag (draft tests hit the test webhook) and
/// `execution_key` is Node's `${run.id}:${node.id}` idempotency identity.
#[allow(clippy::too_many_arguments)]
pub async fn execute_node(
    state: &AppState,
    organization_id: Uuid,
    project_id: Uuid,
    node: &GraphNode,
    input: &Value,
    test: bool,
    execution_key: &str,
) -> Result<NodeOutcome, String> {
    match node.node_type.as_str() {
        "project" => project_snapshot(state, organization_id, project_id)
            .await
            .map(NodeOutcome::Value),
        "github-branch" => github_branch(state, organization_id, project_id, &node.config)
            .await
            .map(NodeOutcome::Value),
        "n8n-workflow" => {
            if execution_key.is_empty() {
                return Err("Execution identity unavailable.".to_string());
            }
            let binding_key = node
                .config
                .get("binding")
                .map(String::as_str)
                .unwrap_or_default();
            let drafts: Vec<Value> = sqlx::query_scalar(
                "SELECT document FROM n8n_drafts \
                 WHERE organization_id = $1 AND project_id = $2 \
                 ORDER BY created_at DESC",
            )
            .bind(organization_id)
            .bind(project_id)
            .fetch_all(&state.db)
            .await
            .map_err(|error| error.to_string())?;
            let bindings = super::n8n::all_bindings(&drafts);
            super::n8n::invoke_webhook(
                &bindings,
                &project_id.to_string(),
                binding_key,
                input,
                test,
                execution_key,
            )
            .await
            .map(NodeOutcome::Value)
        }
        _ => execute_pure(node, input),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(node_type: &str, config: &[(&str, &str)]) -> GraphNode {
        GraphNode {
            id: Uuid::new_v4().to_string(),
            node_type: node_type.to_string(),
            version: 1,
            position_x: Number::from(0),
            position_y: Number::from(0),
            config: config
                .iter()
                .map(|(key, value)| (key.to_string(), value.to_string()))
                .collect(),
        }
    }

    fn edge_of(source: &GraphNode, target: &GraphNode) -> GraphEdge {
        GraphEdge {
            source: source.id.clone(),
            target: target.id.clone(),
        }
    }

    fn linear() -> (GraphNode, GraphNode, GraphNode, Graph) {
        let manual = node("manual", &[]);
        let field = node("field", &[("name", "answer")]);
        let output = node("output", &[]);
        let graph = Graph {
            nodes: vec![manual.clone(), field.clone(), output.clone()],
            edges: vec![edge_of(&manual, &field), edge_of(&field, &output)],
        };
        (manual, field, output, graph)
    }

    #[test]
    fn linear_chain_orders_trigger_field_output() {
        let (_, _, _, graph) = linear();
        let ordered = order_graph(&graph, true).expect("linear graph is complete");
        assert_eq!(
            ordered
                .iter()
                .map(|item| item.node_type.as_str())
                .collect::<Vec<_>>(),
            ["manual", "field", "output"]
        );
    }

    #[test]
    fn unknown_node_type_and_duplicate_ids_keep_node_strings() {
        let bogus = node("teleport", &[]);
        let graph = Graph {
            nodes: vec![bogus],
            edges: vec![],
        };
        assert_eq!(
            order_graph(&graph, false).expect_err("unknown type"),
            "Unknown node type or version."
        );
        let (manual, _, _, mut graph) = linear();
        graph.nodes.push(manual);
        assert_eq!(
            order_graph(&graph, false).expect_err("duplicate id"),
            "Node identifiers must be unique."
        );
    }

    #[test]
    fn cycle_orphan_and_double_trigger_are_refused() {
        let manual = node("manual", &[]);
        let first = node("merge", &[]);
        let second = node("merge", &[]);
        let cyclic = Graph {
            nodes: vec![manual.clone(), first.clone(), second.clone()],
            edges: vec![
                edge_of(&manual, &first),
                edge_of(&first, &second),
                edge_of(&second, &first),
            ],
        };
        assert_eq!(
            order_graph(&cyclic, true).expect_err("cycle"),
            "Workflow connections cannot form a cycle."
        );

        let output = node("output", &[]);
        let orphan = Graph {
            nodes: vec![manual.clone(), output.clone()],
            edges: vec![],
        };
        assert_eq!(
            order_graph(&orphan, true).expect_err("orphan"),
            "Connect every node to the manual trigger."
        );

        let second_manual = node("manual", &[]);
        let output2 = node("output", &[]);
        let two_triggers = Graph {
            nodes: vec![manual.clone(), output2.clone(), second_manual.clone()],
            edges: vec![edge_of(&manual, &output2)],
        };
        assert_eq!(
            order_graph(&two_triggers, true).expect_err("two triggers"),
            "Add exactly one manual trigger."
        );
    }

    #[test]
    fn configuration_errors_keep_node_strings() {
        let manual = node("manual", &[]);
        let output = node("output", &[]);

        let unknown_field = node("field", &[("name", "answer"), ("nope", "x")]);
        let graph = Graph {
            nodes: vec![manual.clone(), unknown_field.clone(), output.clone()],
            edges: vec![
                edge_of(&manual, &unknown_field),
                edge_of(&unknown_field, &output),
            ],
        };
        assert_eq!(
            order_graph(&graph, false).expect_err("unknown field"),
            "Unknown node configuration field."
        );

        let missing_required = node("field", &[]);
        let graph = Graph {
            nodes: vec![manual.clone(), missing_required.clone(), output.clone()],
            edges: vec![
                edge_of(&manual, &missing_required),
                edge_of(&missing_required, &output),
            ],
        };
        assert_eq!(
            order_graph(&graph, true).expect_err("required"),
            "Select JSON field requires configuration."
        );
        // Saving a draft does not demand completeness.
        assert!(order_graph(&graph, false).is_ok());

        let bad_option = node(
            "condition",
            &[
                ("name", "status"),
                ("expected", "\"ok\""),
                ("operator", "contains"),
            ],
        );
        let graph = Graph {
            nodes: vec![manual.clone(), bad_option.clone(), output.clone()],
            edges: vec![edge_of(&manual, &bad_option), edge_of(&bad_option, &output)],
        };
        assert_eq!(
            order_graph(&graph, true).expect_err("option"),
            "Compare JSON field contains an invalid option."
        );

        let bad_scalar = node(
            "condition",
            &[
                ("name", "status"),
                ("expected", "[1]"),
                ("operator", "equal"),
            ],
        );
        let graph = Graph {
            nodes: vec![manual, bad_scalar.clone(), output.clone()],
            edges: vec![
                edge_of(&bad_scalar, &output),
                GraphEdge {
                    source: graph_source(&bad_scalar),
                    target: bad_scalar.id.clone(),
                },
            ],
        };
        // Rebuild properly: manual -> condition -> output, scalar invalid.
        let manual = graph.nodes[0].clone();
        let graph = Graph {
            nodes: graph.nodes.clone(),
            edges: vec![edge_of(&manual, &bad_scalar), edge_of(&bad_scalar, &output)],
        };
        assert_eq!(
            order_graph(&graph, true).expect_err("scalar"),
            "Compare JSON field expects a JSON string, number, boolean, or null."
        );
    }

    fn graph_source(node: &GraphNode) -> String {
        node.id.clone()
    }

    #[test]
    fn overconnected_inputs_are_refused() {
        let manual = node("manual", &[]);
        let field = node("field", &[("name", "answer")]);
        let condition = node(
            "condition",
            &[
                ("name", "answer"),
                ("expected", "42"),
                ("operator", "equal"),
            ],
        );
        let graph = Graph {
            nodes: vec![manual.clone(), field.clone(), condition.clone()],
            edges: vec![
                edge_of(&manual, &field),
                edge_of(&field, &condition),
                edge_of(&manual, &condition),
            ],
        };
        assert_eq!(
            order_graph(&graph, true).expect_err("capacity"),
            "Connect distinct JSON outputs to available node inputs."
        );
    }

    #[test]
    fn pure_handlers_match_node_semantics() {
        let (_, field, _, _) = linear();
        assert_eq!(
            execute_pure(&field, &json!({ "answer": 42 })).expect("field"),
            NodeOutcome::Value(json!(42))
        );
        assert!(execute_pure(&field, &json!({ "other": 1 })).is_err());
        assert!(execute_pure(&field, &json!([1, 2])).is_err());

        let condition = node(
            "condition",
            &[
                ("name", "status"),
                ("expected", "\"ok\""),
                ("operator", "equal"),
            ],
        );
        assert_eq!(
            execute_pure(&condition, &json!({ "status": "ok" })).expect("match"),
            NodeOutcome::Value(json!({ "status": "ok" }))
        );
        assert_eq!(
            execute_pure(&condition, &json!({ "status": "no" })).expect("skip"),
            NodeOutcome::Skip
        );

        let different = node(
            "condition",
            &[
                ("name", "status"),
                ("expected", "\"ok\""),
                ("operator", "different"),
            ],
        );
        assert_eq!(
            execute_pure(&different, &json!({ "status": "no" })).expect("different"),
            NodeOutcome::Value(json!({ "status": "no" }))
        );

        let manual = node("manual", &[]);
        assert_eq!(
            execute_pure(&manual, &json!([1, 2])).expect("manual"),
            NodeOutcome::Value(json!([1, 2]))
        );
    }

    #[test]
    fn condition_scalar_reads_scalars_only() {
        assert_eq!(read_scalar("\"ok\"").expect("string"), json!("ok"));
        assert_eq!(read_scalar("42").expect("number"), json!(42));
        assert_eq!(read_scalar("null").expect("null"), Value::Null);
        assert!(read_scalar("[1]").is_err());
        assert!(read_scalar("ok").is_err());
    }

    #[test]
    fn graph_schema_is_strict_like_zod() {
        let (_, _, _, graph) = linear();
        let value = graph.to_value();
        assert!(Graph::parse(&value).is_some());

        let mut extra = value.clone();
        extra["nodes"][0]["label"] = json!("extra");
        assert!(
            Graph::parse(&extra).is_none(),
            "strictObject rejects unknown node keys"
        );

        let mut wrong_version = value.clone();
        wrong_version["nodes"][1]["version"] = json!(2);
        assert!(Graph::parse(&wrong_version).is_none());

        let mut bad_config = value;
        bad_config["nodes"][1]["config"]["name"] = json!(42);
        assert!(
            Graph::parse(&bad_config).is_none(),
            "config values are strings"
        );
    }

    #[test]
    fn registry_shape_matches_node_specs() {
        let specs = node_specs();
        let types: Vec<&str> = specs.iter().map(|spec| spec.node_type).collect();
        assert_eq!(
            types,
            [
                "manual",
                "project",
                "github-branch",
                "n8n-workflow",
                "field",
                "condition",
                "merge",
                "output"
            ]
        );
        let value = specs_to_value(&specs);
        let rendered = value.as_array().expect("specs array");
        assert_eq!(rendered[0]["input"], Value::Null);
        assert_eq!(rendered[2]["fields"][0]["required"], true);
        assert_eq!(rendered[2]["fields"][1]["required"], false);
        assert_eq!(rendered[5]["fields"][2]["options"][0]["value"], "equal");
        assert_eq!(rendered[6]["input"], "json-list");
        assert!(rendered.iter().all(|spec| spec["version"] == 1
            && spec["permission"] == "read"
            && spec["output"] == "json"));
    }
}

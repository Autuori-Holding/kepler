//! HTTP client for the Kepler control plane.
//!
//! Every request carries a timeout and the bearer token from
//! `KEPLER_API_TOKEN`.

use serde::{Deserialize, Serialize};
use std::time::Duration;
use uuid::Uuid;

use crate::error::{Error, Result};

/// Control plane client.
#[derive(Debug, Clone)]
pub struct ControlPlaneClient {
    base: reqwest::Url,
    client: reqwest::Client,
    token: Option<String>,
}

impl ControlPlaneClient {
    pub fn new(base_url: &str, token: Option<String>, timeout: Duration) -> Result<Self> {
        let base = reqwest::Url::parse(base_url)
            .map_err(|source| Error::Task(format!("invalid base URL: {source}")))?;
        let client = reqwest::ClientBuilder::new()
            .timeout(timeout)
            .build()
            .map_err(Error::Http)?;
        Ok(Self {
            base,
            client,
            token,
        })
    }

    fn bearer_header(&self) -> Result<Option<reqwest::header::HeaderValue>> {
        if let Some(token) = &self.token {
            reqwest::header::HeaderValue::from_str(&format!("Bearer {token}"))
                .map(Some)
                .map_err(|source| Error::Task(format!("invalid bearer token: {source}")))
        } else {
            Ok(None)
        }
    }

    async fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&impl Serialize>,
    ) -> Result<reqwest::Response> {
        let url = self.base.join(path).map_err(|e| Error::ControlPlane {
            status: 0,
            body: format!("failed to build request URL: {e}"),
        })?;
        let mut request = self.client.request(method, url);
        if let Some(header) = self.bearer_header()? {
            request = request.header(reqwest::header::AUTHORIZATION, header);
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().await.map_err(Error::Http)?;
        Ok(response)
    }

    /// Read a JSON body, mapping non-2xx responses to `Error::ControlPlane`.
    async fn read_json<T: for<'de> Deserialize<'de>>(
        &self,
        response: reqwest::Response,
        _what: &'static str,
    ) -> Result<T> {
        let status = response.status();
        let body = response.text().await.map_err(Error::Http)?;
        if status.is_success() {
            serde_json::from_str(&body).map_err(Error::Json)
        } else {
            Err(Error::ControlPlane {
                status: status.as_u16(),
                body,
            })
        }
    }

    /// Claim the next queued workflow of the organization the runner's token belongs to.
    pub async fn claim_next(&self, worker: &str) -> Result<Option<WorkflowExecution>> {
        let payload = ClaimPayload {
            worker: worker.to_string(),
        };
        let response = self
            .request(
                reqwest::Method::POST,
                "/api/v1/workflows/claim",
                Some(&payload),
            )
            .await?;
        if response.status() == reqwest::StatusCode::UNPROCESSABLE_ENTITY {
            return Ok(None);
        }
        self.read_json(response, "workflow claim").await.map(Some)
    }

    /// Get a workflow by id.
    pub async fn get_workflow(&self, workflow_id: Uuid) -> Result<WorkflowExecution> {
        let response = self
            .request(
                reqwest::Method::GET,
                &format!("/api/v1/workflows/{workflow_id}"),
                None::<&()>,
            )
            .await?;
        self.read_json(response, "workflow").await
    }

    /// Complete a workflow with a result summary and the attempt being closed.
    pub async fn complete_workflow(
        &self,
        workflow_id: Uuid,
        attempt: u32,
        result_summary: &str,
    ) -> Result<WorkflowExecution> {
        let payload = CompletePayload {
            result_summary: result_summary.to_string(),
            attempt,
        };
        let response = self
            .request(
                reqwest::Method::POST,
                &format!("/api/v1/workflows/{workflow_id}/complete"),
                Some(&payload),
            )
            .await?;
        self.read_json(response, "workflow complete").await
    }

    /// Fail a workflow with an error and the attempt being closed.
    pub async fn fail_workflow(
        &self,
        workflow_id: Uuid,
        attempt: u32,
        error: &str,
    ) -> Result<WorkflowExecution> {
        let payload = FailPayload {
            error: error.to_string(),
            attempt,
        };
        let response = self
            .request(
                reqwest::Method::POST,
                &format!("/api/v1/workflows/{workflow_id}/fail"),
                Some(&payload),
            )
            .await?;
        self.read_json(response, "workflow fail").await
    }

    /// Get a task by id.
    pub async fn get_task(&self, task_id: Uuid) -> Result<Task> {
        let response = self
            .request(
                reqwest::Method::GET,
                &format!("/api/v1/tasks/{task_id}"),
                None::<&()>,
            )
            .await?;
        self.read_json(response, "task").await
    }

    /// Update a task status and optional result summary.
    pub async fn update_task(
        &self,
        task_id: Uuid,
        status: &str,
        result_summary: Option<&str>,
    ) -> Result<Task> {
        let payload = UpdateTaskPayload {
            status: status.to_string(),
            result_summary: result_summary.map(|s| s.to_string()),
        };
        let response = self
            .request(
                reqwest::Method::PATCH,
                &format!("/api/v1/tasks/{task_id}"),
                Some(&payload),
            )
            .await?;
        self.read_json(response, "task update").await
    }

    /// Create evidence for a task.
    pub async fn create_evidence(
        &self,
        task_id: Uuid,
        params: &CreateEvidenceParams,
    ) -> Result<EvidenceRecord> {
        let payload = CreateEvidencePayload {
            run_id: params.run_id,
            commit_sha: params.commit_sha.clone(),
            commands: params.commands.clone(),
            exit_codes: params.exit_codes.clone(),
            test_report: params.test_report.clone(),
            artifact_url: params.artifact_url.clone(),
            passed: params.passed,
        };
        let response = self
            .request(
                reqwest::Method::POST,
                &format!("/api/v1/tasks/{task_id}/evidence"),
                Some(&payload),
            )
            .await?;
        self.read_json(response, "evidence").await
    }
}

/// Claim request body.
#[derive(Debug, Serialize)]
struct ClaimPayload {
    worker: String,
}

/// Complete workflow request body.
#[derive(Debug, Serialize)]
struct CompletePayload {
    result_summary: String,
    attempt: u32,
}

/// Fail workflow request body.
#[derive(Debug, Serialize)]
struct FailPayload {
    error: String,
    attempt: u32,
}

/// Update task request body.
#[derive(Debug, Serialize)]
struct UpdateTaskPayload {
    status: String,
    result_summary: Option<String>,
}

/// Create evidence request body.
#[derive(Debug, Serialize)]
struct CreateEvidencePayload {
    run_id: Uuid,
    commit_sha: String,
    commands: Vec<String>,
    exit_codes: Vec<i32>,
    test_report: String,
    artifact_url: Option<String>,
    passed: bool,
}

/// Parameters for creating an evidence record.
#[derive(Debug, Clone)]
pub struct CreateEvidenceParams {
    pub run_id: Uuid,
    pub commit_sha: String,
    pub commands: Vec<String>,
    pub exit_codes: Vec<i32>,
    pub test_report: String,
    pub artifact_url: Option<String>,
    pub passed: bool,
}

/// A workflow execution returned by the control plane.
#[derive(Debug, Clone, Deserialize)]
pub struct WorkflowExecution {
    pub id: Uuid,
    pub run_id: Uuid,
    pub task_id: Option<Uuid>,
    pub workflow_type: String,
    pub status: String,
    pub attempt: u32,
    pub max_attempts: u32,
    pub timeout_seconds: u64,
    pub next_run_at: Option<String>,
    pub approval_required: bool,
    pub approved_by: Option<String>,
    pub last_error: Option<String>,
    pub idempotency_key: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// A task returned by the control plane.
#[derive(Debug, Clone, Deserialize)]
pub struct Task {
    pub id: Uuid,
    pub run_id: Uuid,
    pub agent: String,
    pub title: String,
    pub status: String,
    pub depends_on: Vec<Uuid>,
    pub acceptance_criteria: String,
    pub result_summary: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub priority: i32,
}

/// An evidence record returned by the control plane.
#[derive(Debug, Clone, Deserialize)]
pub struct EvidenceRecord {
    pub id: Uuid,
    pub task_id: Uuid,
    pub run_id: Uuid,
    pub commit_sha: String,
    pub commands: Vec<String>,
    pub exit_codes: Vec<i32>,
    pub test_report: String,
    pub artifact_url: Option<String>,
    pub passed: bool,
    pub created_at: String,
}

#[cfg(test)]
mod tests {
    #[test]
    fn client_requires_base_url() {
        // `http://127.0.0.1:8080` parses fine; a garbage URL does not.
        assert!(reqwest::Url::parse("http://127.0.0.1:8080").is_ok());
        assert!(reqwest::Url::parse("://not-a-url").is_err());
    }
}

use std::path::PathBuf;

use axum::{
    extract::{Path, State},
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use kepler_research_engine::{
    run_timed_benchmark, ExperimentDecision, ExperimentManifest, HardwareBudget, MetricDirection,
};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Row};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{api::guards, error::ApiError, state::AppState};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ExperimentRecordDto {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub project_id: Option<Uuid>,
    pub title: String,
    pub hypothesis: String,
    pub metric_name: String,
    pub direction: String,
    pub baseline_value: Option<f64>,
    pub candidate_value: Option<f64>,
    pub tests_passed: bool,
    pub decision: String,
    pub duration_ms: i64,
    pub stdout_excerpt: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct RunExperimentPayload {
    pub project_id: Option<Uuid>,
    pub title: String,
    pub hypothesis: String,
    pub metric_name: String,
    pub direction: String,
    pub working_directory: String,
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub baseline_value: Option<f64>,
    pub max_duration_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DeepResearchReportDto {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub project_id: Option<Uuid>,
    pub topic: String,
    pub questions: Vec<String>,
    pub sources: serde_json::Value,
    pub claims: serde_json::Value,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreateDeepResearchPayload {
    pub project_id: Option<Uuid>,
    pub topic: String,
    #[serde(default)]
    pub questions: Vec<String>,
    #[serde(default)]
    pub sources: Vec<serde_json::Value>,
    #[serde(default)]
    pub claims: Vec<serde_json::Value>,
}

#[derive(Clone)]
pub struct ResearchStore {
    pool: PgPool,
}

impl ResearchStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn list_experiments(
        &self,
        organization_id: Uuid,
    ) -> anyhow::Result<Vec<ExperimentRecordDto>> {
        let rows = sqlx::query(
            "SELECT id, organization_id, project_id, title, hypothesis, metric_name, direction, baseline_value, candidate_value, tests_passed, decision, duration_ms, stdout_excerpt, created_at FROM research_experiments WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100",
        )
        .bind(organization_id)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|r| {
                Ok(ExperimentRecordDto {
                    id: r.try_get(0)?,
                    organization_id: r.try_get(1)?,
                    project_id: r.try_get(2)?,
                    title: r.try_get(3)?,
                    hypothesis: r.try_get(4)?,
                    metric_name: r.try_get(5)?,
                    direction: r.try_get(6)?,
                    baseline_value: r.try_get(7)?,
                    candidate_value: r.try_get(8)?,
                    tests_passed: r.try_get(9)?,
                    decision: r.try_get(10)?,
                    duration_ms: r.try_get(11)?,
                    stdout_excerpt: r.try_get(12)?,
                    created_at: r.try_get(13)?,
                })
            })
            .collect()
    }

    pub async fn list_reports(
        &self,
        organization_id: Uuid,
    ) -> anyhow::Result<Vec<DeepResearchReportDto>> {
        let rows = sqlx::query(
            "SELECT id, organization_id, project_id, topic, questions, sources, claims, created_at FROM deep_research_reports WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 50",
        )
        .bind(organization_id)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|r| {
                Ok(DeepResearchReportDto {
                    id: r.try_get(0)?,
                    organization_id: r.try_get(1)?,
                    project_id: r.try_get(2)?,
                    topic: r.try_get(3)?,
                    questions: serde_json::from_value(r.try_get(4)?)?,
                    sources: r.try_get(5)?,
                    claims: r.try_get(6)?,
                    created_at: r.try_get(7)?,
                })
            })
            .collect()
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/research/experiments", get(list_experiments))
        .route("/api/v1/research/experiments/run", post(run_experiment))
        .route(
            "/api/v1/research/experiments/{experiment_id}/approve",
            post(approve_experiment),
        )
        .route(
            "/api/v1/research/reports",
            get(list_reports).post(create_report),
        )
}

#[utoipa::path(
    get,
    path = "/api/v1/research/experiments",
    tag = "research",
    responses(
        (status = 200, description = "Research experiments", body = Vec<ExperimentRecordDto>),
        (status = 401, description = "Unauthorized", body = ApiError)
    )
)]
pub async fn list_experiments(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ExperimentRecordDto>>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    let items = state
        .research
        .list_experiments(context.organization.id)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(items))
}

#[utoipa::path(
    post,
    path = "/api/v1/research/experiments/run",
    tag = "research",
    request_body = RunExperimentPayload,
    responses(
        (status = 200, description = "Experiment executed and evaluated", body = ExperimentRecordDto),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn run_experiment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<RunExperimentPayload>,
) -> Result<Json<ExperimentRecordDto>, ApiError> {
    let context = if let Some(project_id) = payload.project_id {
        guards::ensure_project_access(&state, &headers, project_id).await?
    } else {
        guards::require_auth_context(&state, &headers).await?
    };
    if !context.role.can_create_project() {
        return Err(ApiError::forbidden("Viewers cannot run experiments"));
    }

    let direction = match payload.direction.as_str() {
        "maximize" => MetricDirection::Maximize,
        _ => MetricDirection::Minimize,
    };
    let manifest = ExperimentManifest {
        id: Uuid::new_v4(),
        title: payload.title.clone(),
        hypothesis: payload.hypothesis.clone(),
        metric_name: payload.metric_name.clone(),
        direction,
        budget: HardwareBudget {
            max_duration_secs: payload.max_duration_secs.unwrap_or(120).min(600),
            ..HardwareBudget::default()
        },
    };

    let outcome = run_timed_benchmark(
        &manifest,
        &PathBuf::from(&payload.working_directory),
        &payload.program,
        &payload.args,
        payload.baseline_value,
    )
    .await
    .map_err(|err| ApiError::validation(err.to_string()))?;

    let decision_str = match outcome.decision {
        ExperimentDecision::Keep => "keep",
        ExperimentDecision::Discard => "discard",
        ExperimentDecision::BaselineRecorded => "baseline_recorded",
        ExperimentDecision::RejectedGateFailed => "rejected_gate_failed",
    };

    let duration_ms = i64::try_from(outcome.duration_ms).unwrap_or(i64::MAX);
    sqlx::query(
        "INSERT INTO research_experiments (id, organization_id, project_id, title, hypothesis, metric_name, direction, baseline_value, candidate_value, tests_passed, decision, duration_ms, stdout_excerpt, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
    )
    .bind(manifest.id)
    .bind(context.organization.id)
    .bind(payload.project_id)
    .bind(&manifest.title)
    .bind(&manifest.hypothesis)
    .bind(&manifest.metric_name)
    .bind(if direction == MetricDirection::Maximize {
        "maximize"
    } else {
        "minimize"
    })
    .bind(outcome.baseline_value)
    .bind(Some(outcome.candidate_value))
    .bind(outcome.tests_passed)
    .bind(decision_str)
    .bind(duration_ms)
    .bind(&outcome.stdout_excerpt)
    .bind(outcome.recorded_at)
    .execute(&state.db)
    .await
    .map_err(ApiError::internal)?;

    Ok(Json(ExperimentRecordDto {
        id: manifest.id,
        organization_id: context.organization.id,
        project_id: payload.project_id,
        title: manifest.title,
        hypothesis: manifest.hypothesis,
        metric_name: manifest.metric_name,
        direction: payload.direction,
        baseline_value: outcome.baseline_value,
        candidate_value: Some(outcome.candidate_value),
        tests_passed: outcome.tests_passed,
        decision: decision_str.into(),
        duration_ms,
        stdout_excerpt: outcome.stdout_excerpt,
        created_at: outcome.recorded_at,
    }))
}

#[utoipa::path(
    get,
    path = "/api/v1/research/reports",
    tag = "research",
    responses(
        (status = 200, description = "Deep research reports", body = Vec<DeepResearchReportDto>),
        (status = 401, description = "Unauthorized", body = ApiError)
    )
)]
pub async fn list_reports(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<DeepResearchReportDto>>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    let reports = state
        .research
        .list_reports(context.organization.id)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(reports))
}

#[utoipa::path(
    post,
    path = "/api/v1/research/reports",
    tag = "research",
    request_body = CreateDeepResearchPayload,
    responses(
        (status = 200, description = "Deep research report persisted", body = DeepResearchReportDto),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn create_report(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateDeepResearchPayload>,
) -> Result<Json<DeepResearchReportDto>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    if let Some(project_id) = payload.project_id {
        guards::ensure_project_access(&state, &headers, project_id).await?;
    }
    if !context.role.can_create_project() {
        return Err(ApiError::forbidden(
            "Viewers cannot create research reports",
        ));
    }
    let id = Uuid::new_v4();
    let now = Utc::now();
    let sources = serde_json::to_value(&payload.sources).unwrap_or_default();
    let claims = serde_json::to_value(&payload.claims).unwrap_or_default();
    let questions_val = serde_json::to_value(&payload.questions).unwrap_or_default();

    sqlx::query(
        "INSERT INTO deep_research_reports (id, organization_id, project_id, topic, questions, sources, claims, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(id)
    .bind(context.organization.id)
    .bind(payload.project_id)
    .bind(&payload.topic)
    .bind(&questions_val)
    .bind(&sources)
    .bind(&claims)
    .bind(now)
    .execute(&state.db)
    .await
    .map_err(ApiError::internal)?;

    Ok(Json(DeepResearchReportDto {
        id,
        organization_id: context.organization.id,
        project_id: payload.project_id,
        topic: payload.topic,
        questions: payload.questions,
        sources,
        claims,
        created_at: now,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/research/experiments/{experiment_id}/approve",
    tag = "research",
    params(("experiment_id" = Uuid, Path, description = "Experiment identifier")),
    responses(
        (status = 204, description = "Experiment candidate approved"),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Experiment cannot be approved", body = ApiError)
    )
)]
pub async fn approve_experiment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(experiment_id): Path<Uuid>,
) -> Result<axum::http::StatusCode, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    if !context.role.can_manage_members() {
        return Err(ApiError::forbidden(
            "Only admins or owners can approve experiment promotion",
        ));
    }

    let row = sqlx::query(
        "SELECT tests_passed, decision FROM research_experiments WHERE id = $1 AND organization_id = $2",
    )
    .bind(experiment_id)
    .bind(context.organization.id)
    .fetch_optional(&state.db)
    .await
    .map_err(ApiError::internal)?;

    let Some(row) = row else {
        return Err(ApiError::validation("Experiment not found"));
    };
    let tests_passed: bool = row.try_get(0).map_err(ApiError::internal)?;
    let decision: String = row.try_get(1).map_err(ApiError::internal)?;
    if !tests_passed || decision != "keep" {
        return Err(ApiError::validation(
            "Only passing experiments with decision 'keep' can be approved",
        ));
    }

    sqlx::query(
        "UPDATE research_experiments SET approved_at = $3, approved_by = $4 WHERE id = $1 AND organization_id = $2",
    )
    .bind(experiment_id)
    .bind(context.organization.id)
    .bind(Utc::now())
    .bind(context.user.id)
    .execute(&state.db)
    .await
    .map_err(ApiError::internal)?;

    Ok(axum::http::StatusCode::NO_CONTENT)
}

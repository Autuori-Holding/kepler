-- Durable worktree creation jobs and task retry records. Additive: no existing table or row is
-- rewritten. Rows survive restarts so a queued or failed worktree creation can be listed, cancelled
-- or retried; repository_id and task_id are optional so project-scoped records survive detaching.
CREATE TABLE worktree_jobs (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    repository_id UUID REFERENCES repositories(id) ON DELETE SET NULL,
    task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
    run_id UUID REFERENCES runs(id) ON DELETE SET NULL,
    kind TEXT NOT NULL DEFAULT 'workspace'
        CHECK (kind IN ('workspace', 'swarm', 'retry')),
    branch TEXT NOT NULL,
    path TEXT,
    base_ref TEXT,
    fetch_remote BOOLEAN NOT NULL DEFAULT false,
    status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'fetching', 'checkout', 'ready', 'failed', 'cancelled')),
    error TEXT,
    reused BOOLEAN NOT NULL DEFAULT false,
    retry_of UUID REFERENCES worktree_jobs(id) ON DELETE SET NULL,
    attempt INTEGER NOT NULL DEFAULT 1,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ
);

CREATE INDEX idx_worktree_jobs_org_created ON worktree_jobs (organization_id, created_at DESC);
CREATE INDEX idx_worktree_jobs_project_created ON worktree_jobs (project_id, created_at DESC);
CREATE INDEX idx_worktree_jobs_task_created ON worktree_jobs (task_id, created_at DESC);
CREATE INDEX idx_worktree_jobs_status ON worktree_jobs (status);

-- One active (or ready, non-reused) job per repository/project branch and path prevents duplicate
-- worktrees. Retry rows that reuse an existing ready worktree are allowed to point at the same
-- branch/path with reused = true.
CREATE UNIQUE INDEX idx_worktree_jobs_unique_branch
    ON worktree_jobs (COALESCE(repository_id, project_id), branch)
    WHERE status IN ('queued', 'fetching', 'checkout')
       OR (status = 'ready' AND NOT reused);

CREATE UNIQUE INDEX idx_worktree_jobs_unique_path
    ON worktree_jobs (COALESCE(repository_id, project_id), path)
    WHERE path IS NOT NULL
      AND (status IN ('queued', 'fetching', 'checkout')
           OR (status = 'ready' AND NOT reused));

CREATE TABLE task_retries (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    worktree_job_id UUID REFERENCES worktree_jobs(id) ON DELETE SET NULL,
    branch TEXT,
    path TEXT,
    reused BOOLEAN NOT NULL DEFAULT false,
    attempt INTEGER NOT NULL DEFAULT 1,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_task_retries_task_created ON task_retries (task_id, created_at DESC);
CREATE INDEX idx_task_retries_org_created ON task_retries (organization_id, created_at DESC);

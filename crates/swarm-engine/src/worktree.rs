use std::path::{Path, PathBuf};

use thiserror::Error;
use tokio::process::Command;
use uuid::Uuid;

/// Git runs on the host inside folders a worker has written to, so nothing from those folders may
/// run with it: no hooks and no filesystem monitor.
const GIT_CONFIG: [&str; 12] = [
    "-c",
    "user.name=kepler-swarm",
    "-c",
    "user.email=swarm@kepler.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.quotePath=false",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
];

#[derive(Debug, Error)]
pub enum WorktreeError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("git {args} failed: {stderr}")]
    Git { args: String, stderr: String },
    #[error("merge conflict while merging {branch}")]
    MergeConflict { branch: String },
}

/// Untracked caches that never count as work. A tracked file of the same name still does.
const CACHE_EXCLUDES: [&str; 5] = [
    "--exclude=__pycache__/",
    "--exclude=*.pyc",
    "--exclude=.pytest_cache/",
    "--exclude=.mypy_cache/",
    "--exclude=.ruff_cache/",
];

#[derive(Debug, Clone)]
pub struct Worktree {
    pub branch: String,
    pub path: PathBuf,
}

/// Creates isolated Git worktrees, one branch per task, so parallel agents never share files.
#[derive(Debug, Clone)]
pub struct WorktreeManager {
    repo: PathBuf,
    root: PathBuf,
    /// When set, the branch is `{prefix}/{name}` in the root itself, not `swarm/{run}/{name}`.
    flat_prefix: Option<String>,
}

impl WorktreeManager {
    pub fn new(repo: impl Into<PathBuf>, root: impl Into<PathBuf>) -> Self {
        Self {
            repo: repo.into(),
            root: root.into(),
            flat_prefix: None,
        }
    }

    /// Names branches `{prefix}/{name}`, as the orchestrator does with `work/<name>`.
    pub fn with_flat_prefix(mut self, prefix: impl Into<String>) -> Self {
        self.flat_prefix = Some(prefix.into());
        self
    }

    pub async fn create(
        &self,
        swarm_id: Uuid,
        name: &str,
        base: &str,
    ) -> Result<Worktree, WorktreeError> {
        let swarm = short_id(swarm_id);
        let slug = slugify(name);
        let (branch, path) = match &self.flat_prefix {
            Some(prefix) => (format!("{prefix}/{slug}"), self.root.join(&slug)),
            None => (
                format!("swarm/{swarm}/{slug}"),
                self.root.join(&swarm).join(&slug),
            ),
        };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let path_arg = path.to_string_lossy().to_string();
        git(
            &self.repo,
            &[
                "worktree",
                "add",
                "-b",
                branch.as_str(),
                path_arg.as_str(),
                base,
            ],
        )
        .await?;
        Ok(Worktree { branch, path })
    }

    pub async fn remove(
        &self,
        worktree: &Worktree,
        delete_branch: bool,
    ) -> Result<(), WorktreeError> {
        let path_arg = worktree.path.to_string_lossy().to_string();
        git(
            &self.repo,
            &["worktree", "remove", "--force", path_arg.as_str()],
        )
        .await?;
        if delete_branch {
            git(&self.repo, &["branch", "-D", worktree.branch.as_str()]).await?;
        }
        Ok(())
    }

    pub async fn head(&self, worktree: &Worktree) -> Result<String, WorktreeError> {
        let out = git(&worktree.path, &["rev-parse", "HEAD"]).await?;
        Ok(out.trim().to_string())
    }

    /// Stages and commits everything. Returns false when there was nothing to commit.
    pub async fn commit_all(
        &self,
        worktree: &Worktree,
        message: &str,
    ) -> Result<bool, WorktreeError> {
        git(&worktree.path, &["add", "-A"]).await?;
        let status = git(&worktree.path, &["status", "--porcelain"]).await?;
        if status.trim().is_empty() {
            return Ok(false);
        }
        git(&worktree.path, &["commit", "-q", "-m", message]).await?;
        Ok(true)
    }

    /// Stages and commits exactly the given files, never `git add -A`.
    pub async fn commit_files(
        &self,
        worktree: &Worktree,
        files: &[String],
        message: &str,
    ) -> Result<bool, WorktreeError> {
        if files.is_empty() {
            return Ok(false);
        }
        let mut args: Vec<&str> = vec!["add", "--"];
        args.extend(files.iter().map(String::as_str));
        git(&worktree.path, &args).await?;
        let status = git(&worktree.path, &["status", "--porcelain"]).await?;
        if status.trim().is_empty() {
            return Ok(false);
        }
        git(&worktree.path, &["commit", "-q", "-m", message]).await?;
        Ok(true)
    }

    /// Files the worker created, modified or deleted since the branch head, before any commit.
    pub async fn worktree_changes(
        &self,
        worktree: &Worktree,
    ) -> Result<Vec<String>, WorktreeError> {
        let tracked = git(&worktree.path, &["diff", "--name-only"]).await?;
        // An interpreter or a test runner writes these on its own: a repository that does not
        // ignore them would otherwise see every Python check as a write outside the perimeter.
        let mut args = vec!["ls-files", "--others", "--exclude-standard"];
        args.extend(CACHE_EXCLUDES);
        let untracked = git(&worktree.path, &args).await?;
        let mut files: Vec<String> = tracked
            .lines()
            .chain(untracked.lines())
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_string)
            .collect();
        files.sort();
        files.dedup();
        Ok(files)
    }

    /// Files changed between `rev` and the current HEAD.
    pub async fn changed_since(
        &self,
        worktree: &Worktree,
        rev: &str,
    ) -> Result<Vec<String>, WorktreeError> {
        let out = git(&worktree.path, &["diff", "--name-only", rev, "HEAD"]).await?;
        Ok(out
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_string)
            .collect())
    }

    /// The full patch between two revisions in the repository they came from.
    pub async fn diff_between(&self, from: &str, to: &str) -> Result<String, WorktreeError> {
        git(&self.repo, &["diff", from, to]).await
    }

    pub async fn reset_hard(&self, worktree: &Worktree, rev: &str) -> Result<(), WorktreeError> {
        git(&worktree.path, &["reset", "--hard", "-q", rev]).await?;
        Ok(())
    }

    /// Returns the worktree to `rev` and deletes untracked files too. Used after a worker was
    /// killed: whatever it wrote before dying must not outlive it.
    pub async fn reset_clean(&self, worktree: &Worktree, rev: &str) -> Result<(), WorktreeError> {
        git(&worktree.path, &["reset", "--hard", "-q", rev]).await?;
        git(&worktree.path, &["clean", "-q", "-f", "-d"]).await?;
        Ok(())
    }

    /// Merges `branch` into the worktree. A conflict is aborted and reported as `MergeConflict`.
    pub async fn merge(&self, worktree: &Worktree, branch: &str) -> Result<(), WorktreeError> {
        match git(&worktree.path, &["merge", "--no-edit", branch]).await {
            Ok(_) => Ok(()),
            Err(WorktreeError::Git { .. }) => {
                let _ = git(&worktree.path, &["merge", "--abort"]).await;
                Err(WorktreeError::MergeConflict {
                    branch: branch.to_string(),
                })
            }
            Err(other) => Err(other),
        }
    }
}

fn short_id(id: Uuid) -> String {
    id.simple().to_string().chars().take(8).collect()
}

fn slugify(name: &str) -> String {
    let slug: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    if slug.is_empty() {
        "task".to_string()
    } else {
        slug
    }
}

async fn git(dir: &Path, args: &[&str]) -> Result<String, WorktreeError> {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(GIT_CONFIG)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .await?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        Err(WorktreeError::Git {
            args: args.join(" "),
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{init_repo, unique_dir};

    #[test]
    fn slugs_are_safe_for_branch_and_directory_names() {
        assert_eq!(slugify("task-a_1"), "task-a_1");
        assert_eq!(slugify("../etc/passwd"), "---etc-passwd");
        assert_eq!(slugify(""), "task");
    }

    #[tokio::test]
    async fn interpreter_caches_are_not_the_workers_changes() {
        let repo = init_repo();
        let root = unique_dir("worktrees");
        let manager = WorktreeManager::new(&repo, &root);
        let tree = manager
            .create(Uuid::new_v4(), "task-cache", "HEAD")
            .await
            .expect("create");

        std::fs::create_dir_all(tree.path.join("pkg/__pycache__")).expect("cache dir");
        std::fs::write(tree.path.join("pkg/__pycache__/calc.cpython-314.pyc"), "x").expect("pyc");
        std::fs::create_dir_all(tree.path.join(".pytest_cache")).expect("pytest dir");
        std::fs::write(tree.path.join(".pytest_cache/README.md"), "x").expect("pytest");
        std::fs::write(tree.path.join("pkg/calc.py"), "x = 1\n").expect("source");

        assert_eq!(
            manager.worktree_changes(&tree).await.expect("changes"),
            vec!["pkg/calc.py".to_string()]
        );

        let _ = std::fs::remove_dir_all(&repo);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn commits_diffs_and_merges_worktrees() {
        let repo = init_repo();
        let root = unique_dir("worktrees");
        let manager = WorktreeManager::new(&repo, &root);
        let swarm = Uuid::new_v4();

        let a = manager
            .create(swarm, "task-a", "HEAD")
            .await
            .expect("create a");
        let before = manager.head(&a).await.expect("head");
        std::fs::write(a.path.join("a.txt"), "alpha\n").expect("write a");
        assert!(manager.commit_all(&a, "a").await.expect("commit a"));
        assert!(!manager.commit_all(&a, "again").await.expect("empty commit"));
        assert_eq!(
            manager.changed_since(&a, &before).await.expect("diff"),
            vec!["a.txt".to_string()]
        );

        let b = manager
            .create(swarm, "task-b", "HEAD")
            .await
            .expect("create b");
        manager.merge(&b, &a.branch).await.expect("merge a into b");
        assert!(b.path.join("a.txt").exists());

        manager.remove(&b, true).await.expect("remove b");
        manager.remove(&a, true).await.expect("remove a");

        let _ = std::fs::remove_dir_all(&repo);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn flat_prefix_names_the_branch_work_and_commits_only_named_files() {
        let repo = init_repo();
        let root = unique_dir("worktrees");
        let manager = WorktreeManager::new(&repo, &root).with_flat_prefix("work");
        let swarm = Uuid::new_v4();

        let tree = manager
            .create(swarm, "greet", "HEAD")
            .await
            .expect("create");
        assert_eq!(tree.branch, "work/greet");

        std::fs::write(tree.path.join("wanted.txt"), "wanted\n").expect("write wanted");
        std::fs::write(tree.path.join("unwanted.txt"), "unwanted\n").expect("write unwanted");
        let changed = manager.worktree_changes(&tree).await.expect("changes");
        assert_eq!(
            changed,
            vec!["unwanted.txt".to_string(), "wanted.txt".to_string()]
        );

        let committed = manager
            .commit_files(&tree, &["wanted.txt".to_string()], "only wanted")
            .await
            .expect("commit");
        assert!(committed);
        let status = git(&tree.path, &["status", "--porcelain"])
            .await
            .expect("status");
        assert!(
            status.contains("?? unwanted.txt"),
            "unwanted file must stay out"
        );
        let shown = git(&tree.path, &["show", "--name-only", "--format=", "HEAD"])
            .await
            .expect("show");
        assert_eq!(shown.trim(), "wanted.txt");

        manager.remove(&tree, true).await.expect("remove");
        let _ = std::fs::remove_dir_all(&repo);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn reports_merge_conflicts_and_leaves_the_worktree_clean() {
        let repo = init_repo();
        let root = unique_dir("worktrees");
        let manager = WorktreeManager::new(&repo, &root);
        let swarm = Uuid::new_v4();

        let left = manager
            .create(swarm, "left", "HEAD")
            .await
            .expect("create left");
        let right = manager
            .create(swarm, "right", "HEAD")
            .await
            .expect("create right");
        std::fs::write(left.path.join("README.md"), "left\n").expect("write left");
        std::fs::write(right.path.join("README.md"), "right\n").expect("write right");
        manager
            .commit_all(&left, "left")
            .await
            .expect("commit left");
        manager
            .commit_all(&right, "right")
            .await
            .expect("commit right");

        let error = manager
            .merge(&left, &right.branch)
            .await
            .expect_err("must conflict");
        assert!(matches!(error, WorktreeError::MergeConflict { .. }));

        let status = git(&left.path, &["status", "--porcelain"])
            .await
            .expect("status");
        assert!(status.trim().is_empty(), "worktree must be clean: {status}");

        let _ = std::fs::remove_dir_all(&repo);
        let _ = std::fs::remove_dir_all(&root);
    }
}

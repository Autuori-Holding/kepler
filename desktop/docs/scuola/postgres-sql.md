# Code School: Postgres and SQL

This school describes how to write SQL, how to change a schema, and how to test it, by copying the repos that do it best. Every rule has an "N/10" count: how many of the ten repos use it, counted with `grep` on real files on December 4, 2026. Examples are lines copied from those repos (max 15 lines, license noted). The check `scripts/scuola/verifica-esempi.py` compares them against the downloaded files.

The vertical is shorter than the first two. It does not measure er0s code.

## 1. How We Chose

- "Code" here means SQL, migrations, extensions, and the tools that govern them. That is why there is also a linter, a migration tool, and a test library.
- Maintenance: last push in 2026 (`gh api repos/<r>`), nine out of ten repos with a push after November 1.
- Real usage: engine, extensions, and tools that others put in production. The "usage" column comes from READMEs and project history, not from our own measurement.
- Recognized quality: the repo's code is cited as a reference by its own users (Supabase for lint, Postgres for regression tests).
- Permissive license. Excluded `timescale/timescaledb` (mixed license), `paradedb/paradedb` (AGPL), `fboulnois/pg_uuidv7` (MPL). In chosen repos we never quote more than 15 lines and write the license under each example.

## 2. The Ten Repos

| Folder | Repo | Stars | Last Push | License | Usage | Why It's School |
|---|---|---|---|---|---|---|
| `postgres` | postgres/postgres | 23080 | 2026-12-04 | PostgreSQL | the database | Regression tests (`src/test/regress/sql` with `expected/`) are the model for how to test SQL. |
| `pgvector` | pgvector/pgvector | 23931 | 2026-12-04 | PostgreSQL | extension offered by managed Postgres services | Version-to-version upgrade scripts and tests with expected output. |
| `supabase-postgres` | supabase/postgres | 1811 | 2026-12-04 | PostgreSQL | Supabase Postgres image | 56 timestamped migrations, `migrate:up` and `migrate:down`, pgTAP tests on privileges and schemas. |
| `splinter` | supabase/splinter | 295 | 2026-11-27 | PostgreSQL | Supabase's database linter | 31 checks written as SQL views, each with a self-rolling-back test. Has a `.sqlfluff`. |
| `pgroll` | xataio/pgroll | 6637 | 2026-11-14 | Apache-2.0 | zero-downtime migrations, release 2026-09-08 | Creates indexes with `CONCURRENTLY`, uses `NOT VALID`, retries on `lock_timeout`, backfills in batches. |
| `graphile-worker` | graphile/worker | 2461 | 2026-12-02 | MIT | job queue on Postgres | 20 numbered migrations, RLS on every table, constraints and `timestamptz` everywhere. |
| `pgmq` | pgmq/pgmq | 5428 | 2026-11-18 | PostgreSQL | message queue on Postgres | Written convention on `search_path`, security tests with a hostile role, dynamic SQL with `format`. |
| `pgtap` | theory/pgtap | 1178 | 2026-09-27 | PostgreSQL (from README) | test library for Postgres | Tests inside a transaction that rolls back, `has_*` and `*_privs_are` functions. |
| `sqlfluff` | sqlfluff/sqlfluff | 10045 | 2026-12-04 | MIT | SQL linter and formatter | Style rules are the official list of what is "well-written SQL". Release 2026-12-03. |
| `strong-migrations` | ankane/strong_migrations | 4459 | 2026-11-29 | MIT | migration checker for Rails | Every dangerous operation has a message with the safe version. The text is the best list of "how not to write it". |

Reserves: `citusdata/pg_cron` (last push 2026-09-08), `graphile/migrate`, `ankane/pgslice`, `sqitchers/sqitch`. Note: sqlfluff and strong-migrations have no schemas of their own. We count them when a rule is in their rules or messages.

## 3. The Patterns

### P1. File-based, Forward-only Migrations with Ordered Names (6/10)

A migration is a new file. You do not rewrite an already applied one.

Who does it: `graphile-worker` (`000001.sql` ... `000020.sql`), `supabase-postgres` (56 timestamped files, all with `migrate:up` and `migrate:down`), `pgmq`, `pgvector` and `pgtap` (one file per version jump, `vector--0.8.6--0.8.7.sql`), `pgroll` (versioned migrations with start, complete, and rollback).

Files that touch rows or blocks start with a guard. This migration takes the locks itself and stops if there are jobs in progress.

**Example** `graphile-worker` `sql/000011.sql:1-11` (MIT)
```sql
--! breaking-change
lock table :GRAPHILE_WORKER_SCHEMA.jobs;
lock table :GRAPHILE_WORKER_SCHEMA.job_queues;

-- If there's any locked jobs, abort via division by zero
select 1/(case when exists (
  select 1
  from :GRAPHILE_WORKER_SCHEMA.jobs
  where locked_at is not null
  and locked_at > NOW() - interval '4 hours'
) then 0 else 1 end);
```

**Why:** after merge a file does not change. Whoever already applied the old version would not know.

### P2. Locks Have a Timeout and Retry (4/10)

Who changes a live schema knows they will wait for locks. They set a `lock_timeout` and retry with exponential backoff, instead of blocking everyone.

Who does it: `pgroll` (retries every query on `lock_timeout`, 12 lines in sources), `strong-migrations` (47 lines, recommends it in every message), `supabase-postgres` (8 second `lock_timeout` on `authenticator` role), `postgres` (lock tests). `graphile-worker` does explicit `lock table` with guard (P1).

**Example** `pgroll` `pkg/db/db.go:38-52` (Apache-2.0)
```go
	for {
		res, err := db.DB.ExecContext(ctx, query, args...)
		if err == nil {
			return res, nil
		}

		pqErr := &pq.Error{}
		if errors.As(err, &pqErr) && pqErr.Code == lockNotAvailableErrorCode {
			if err := sleepCtx(ctx, b.Duration()); err != nil {
				return nil, err
			}
			continue
		}

		return nil, err
```

**Example** `supabase-postgres` `migrations/db/migrations/20231130133139_set_lock_timeout_to_authenticator_role.sql:1-4` (PostgreSQL)
```sql
-- migrate:up
ALTER ROLE authenticator set lock_timeout to '8s';

-- migrate:down
```

**Why:** an `ALTER TABLE` waiting for a lock also blocks all queries behind it.

### P3. Repeatable DDL Where Needed (4/10)

Install scripts and functions use `if not exists` and `create or replace`. So the same file can be re-run without error.

Who does it (files with idempotent form / total in migration folder): `pgtap` 19/20, `pgmq` 35/77, `supabase-postgres` 29/56, `graphile-worker` 6/20.

**Example** `pgmq` `pgmq-extension/sql/pgmq.sql:40-45` (PostgreSQL)
```sql
CREATE TABLE IF NOT EXISTS pgmq.meta (
    queue_name VARCHAR UNIQUE NOT NULL,
    is_partitioned BOOLEAN NOT NULL,
    is_unlogged BOOLEAN NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL
);
```

**Why:** fresh installs and upgraded ones must reach the same state. `pgmq` writes in comments that it compares `pg_dump` output of the two paths.

### P4. Time with time zone, always (5/10)

Date and time columns are `timestamptz`. No `timestamp` without time zone in own schemas. Verified with `grep`: 0 wrong lines in `graphile-worker`, `supabase-postgres`, `pgtap`; `pgmq` has 4 lines, all comments.

Who does it: `graphile-worker` (38 correct lines), `pgmq` (262), `supabase-postgres` (13), `pgtap`, `pgroll`.

**Example** `graphile-worker` `sql/000011.sql:56-60` (MIT)
```sql
  run_at timestamptz default now() not null,
  attempts smallint default 0 not null,
  max_attempts smallint default 25 not null constraint jobs_max_attempts_check check (max_attempts >= 1),
  last_error text,
  created_at timestamptz default now() not null,
```

**Why:** a `timestamp` without time zone changes meaning when the server or client time zone changes.

### P5. Keys and constraints live in the database (5/10)

Primary key with `generated always as identity`. Lengths and limits with `check`. Unique names with `unique`. Foreign keys with `on delete`. When a foreign key is missing by choice, a comment explains why.

Who does it: `graphile-worker` (identity and `check` in tables), `pgmq` (foreign key with `ON DELETE CASCADE`, `unique`), `pgroll` (state with keys and `check`), `splinter` (lints 0001 "foreign key without index" and 0004 "table without primary key" enforce the rule), `supabase-postgres` (`auth` tables with `CONSTRAINT users_pkey PRIMARY KEY`).

**Example** `graphile-worker` `sql/000011.sql:35-42` (MIT)
```sql
create table :GRAPHILE_WORKER_SCHEMA.job_queues (
  id int primary key generated always as identity,
  queue_name text not null unique check (length(queue_name) <= 128),
  locked_at timestamptz,
  locked_by text,
  is_available boolean generated always as ((locked_at is null)) stored not null
);
alter table :GRAPHILE_WORKER_SCHEMA.job_queues enable row level security;
```

**Why:** a constraint in the database applies to every client. A check in code applies only to that code.

### P6. Every function sets its own `search_path` (4/10)

A privileged function, or one running on behalf of another role, declares `set search_path`. The safe value is `pg_catalog, pg_temp`. `security definer` without `search_path` is a defect.

Who does it: `supabase-postgres` (10 of 11 files with `security definer` also have `search_path`; the last migration, `20261016000001`, exists solely to add it), `splinter` (lint 0011 finds functions without; 0010 and 0028 find exposed `security definer` views and functions), `pgmq` (77 `SET search_path` lines in `pgmq.sql`, same count in update file 1.13.0→1.13.1, and a written convention), `pgroll` (`pkg/state/init.sql`, two `security definer` functions with `search_path`). `pgtap` does not: its test functions are not `security definer` and the few `search_path` lines are in tests.

**Example** `pgmq` `pgmq-extension/sql/pgmq.sql:154-159` (PostgreSQL)
```sql
CREATE FUNCTION pgmq.acquire_queue_lock(queue_name TEXT)
RETURNS void AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pgmq.queue_' || queue_name));
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp;
```

**Example** `supabase-postgres` `migrations/db/migrations/20261016000001_search_path_for_supa_functions.sql:3-7` (PostgreSQL)
```sql
create or replace function extensions.grant_pg_graphql_access()
    returns event_trigger
    language plpgsql
    set search_path to pg_catalog, pg_temp
as $func$
```

**Why:** without a fixed `search_path`, the caller can place an object with the same name and have it execute with your privileges.

### P7. RLS enabled on every exposed table, with a lint that checks it (4/10)

After every `create table` in an externally reachable schema comes `enable row level security`. An automated check looks for tables that forgot it.

Who does it: `graphile-worker` (6 `enable row level security` lines in `sql/`, one per created table; 4 tables in final schema), `splinter` (12 lints and 10 tests naming RLS or policy), `postgres` (7 regression files with `row level security`, main one `rowsecurity.sql` with 112 `create policy`), `pgroll` (1 integration test, `pkg/roll/execute_test.go`, and 1 point in `execute.go`).

**Example** `graphile-worker` `sql/000011.sql:44-48` (MIT)
```sql
create table :GRAPHILE_WORKER_SCHEMA.tasks (
  id int primary key generated always as identity,
  identifier text not null unique check (length(identifier) <= 128)
);
alter table :GRAPHILE_WORKER_SCHEMA.tasks enable row level security;
```

**Why:** a table without RLS in an exposed schema is readable by anyone with the role.

### P8. Comments explain the why (4/10)

In SQL files, comments explain a risk, a trade-off, or a required order. They do not repeat the column name. For catalog objects, `COMMENT ON` is also used, which persists in the database.

Who does it (at least 4 SQL `--` comment lines with `because`, `required`, `intentionally`, or `race`, in `.sql` files outside `test/`): `postgres` 71, `pgmq` 14, `graphile-worker` 8, `splinter` 4. Below threshold: `supabase-postgres` 3, `pgtap` 1. `COMMENT ON` in `.sql` files outside `test/`: `pgvector` 299, `postgres` 57, `supabase-postgres` 49.

**Example** `pgmq` `pgmq-extension/sql/pgmq.sql:139-149` (PostgreSQL)
```sql
-- Convention: functions below are SECURITY INVOKER and pin
-- `SET search_path = pg_catalog, pg_temp` so that unqualified references to
-- built-in functions, operators, casts and types (and the dynamic SQL these
-- functions run) resolve against a fixed, non-caller-controlled path rather
-- than the caller's search_path. Keep this clause on any new function, and on
-- the notify_queue_listeners trigger function, which runs implicitly under the
-- inserting role's search_path. The two public partition wrappers are the
-- exception: their pinned internal implementations call pg_partman, which
-- changes the session search_path; the wrappers restore the caller's path.
-- Internal calls into pgmq also use exact argument types to prevent an
-- attacker-created overload in pgmq from winning. See the security tests.
```

**Example** `graphile-worker` `sql/000011.sql:52-52` (MIT)
```sql
  job_queue_id int null, -- not adding 'references' to eke out more performance
```

**Example** `supabase-postgres` `migrations/db/init-scripts/00000000000001-auth-schema.sql:33-33` (PostgreSQL)
```sql
comment on table auth.users is 'Auth: Stores user login data within a secure schema.';
```

### P9. SQL tests run against a real Postgres and roll back (6/10)

A test is a `.sql` file with an expectation. First it creates what it needs, then it checks the result, and finally it does `rollback`, so the database stays as it was. Where an output file is missing, the test uses assertion functions (pgTAP).

Who does it: `splinter` (31 of 31 tests with `begin` and `rollback`, plus `expected/*.out`), `pgtap` (37/37 with `rollback`), `supabase-postgres` (30 of 39 with `rollback`, pgTAP on privileges and schemas), `postgres` (245 files in `src/test/regress/sql`, 80 with `rollback`, all with `expected/`), `pgvector` (`test/sql` with `test/expected`), `pgmq` (`test/sql` with `test/expected`). Also `graphile-worker` and `pgroll` test against a real database, with jest and with Go.

**Example** `splinter` `test/sql/0008_rls_enabled_no_policy.sql:1-19` (PostgreSQL)
```sql
begin;
  set local search_path = '';
  create table public.blog(
    id int primary key
  );
  alter table public.blog enable row level security;
  -- 1 issue
  select * from lint."0008_rls_enabled_no_policy";
  -- resolve the issue
  create policy none_shall_pass on public.blog
  for select
  using (false);
  -- 0 issue
  select * from lint."0008_rls_enabled_no_policy";
```

**Why:** the test shows the defect first, then the fix, then that it disappears. Whoever reads it learns the rule.

### P10. Dynamic SQL with `format` and parameters, never concatenated (4/10)

Identifiers go through `%I` or `QuoteIdentifier`, values through `%L` or `$1`. A string that comes from outside is never glued into the query.

Who does it: `pgmq` (queue queries use `FORMAT` with `%I` and `%L`; three `EXECUTE` with `||` remain in the partitioning function, `pgmq-extension/sql/pgmq.sql:1736`, `:1747` and `:1748`: the table name comes from the caller, passes a character check but is not always quoted with `%I`), `pgroll` (`pq.QuoteIdentifier` in `pkg/backfill/trigger.go` and queries with `$1`), `graphile-worker` (`$1::text` in `src/sql/getJobs.ts`), `postgres` (tests of `format`).

**Example** `pgmq` `pgmq-extension/sql/pgmq.sql:386-399` (PostgreSQL)
```sql
    sql := FORMAT(
        $QUERY$
        WITH cte AS
        (
            SELECT msg_id
            FROM pgmq.%I
            WHERE vt <= clock_timestamp() AND CASE
                WHEN %L != '{}'::jsonb THEN (message @> %2$L)::integer
                ELSE 1
            END = 1
            ORDER BY msg_id ASC
            LIMIT $1
            FOR UPDATE SKIP LOCKED
        )
```

**Why:** it is the only way that leaves no room for injection. `pgmq` is not a perfect example: the three partitioning lines concatenate a name that comes from the caller. The rule for us does not change: external values go through `%L` or `$1`, identifiers through `%I`.

### P11. Slow operations have a written safe version (3/10)

For every operation that locks, the tool or the tests write the form that does not lock. Indexes are created with `CONCURRENTLY`, constraints with `NOT VALID` and then `VALIDATE`, backfills in batches.

Who does it: `strong-migrations` (it is its job, `add_index`, `add_foreign_key`, `add_check_constraint`), `pgroll` (indexes `CONCURRENTLY` in `op_create_index.go`, `NOT VALID` in `constraints.go`, batched backfill of 1000), `postgres` (tests of `VALIDATE CONSTRAINT`, 49 lines). Only three repos: we keep it, but know that the other repos do not show it (they are extensions and queues, they do not change user tables).

**Example** `strong-migrations` `lib/strong_migrations/error_messages.rb:251-265` (MIT)
```ruby
"Adding a foreign key blocks writes on both tables. Instead,
add the foreign key without validating existing rows,
then validate them in a separate migration.

class %{migration_name} < ActiveRecord::Migration%{migration_suffix}
  def change
    %{add_foreign_key_code}
  end
end

class Validate%{migration_name} < ActiveRecord::Migration%{migration_suffix}
  def change
    %{validate_foreign_key_code}
  end
end",
```

**Example** `pgroll` `pkg/migrations/constraints.go:186-191` (Apache-2.0)
```go
func (w *ConstraintSQLWriter) addNotValid() string {
	if w.SkipValidation {
		return " NOT VALID"
	}
	return ""
}
```

**Example** `pgroll` `pkg/backfill/config.go:15-18` (Apache-2.0)
```go
const (
	DefaultBatchSize int           = 1000
	DefaultDelay     time.Duration = 0
)
```

**Why:** `ADD FOREIGN KEY` and normal `CREATE INDEX` block writes on the entire table while scanning rows.

### Sub-threshold observations (less than 3/10, not rules)

- **Uppercase and lowercase.** No agreement. Lowercase: `supabase-postgres`, `splinter`, `graphile-worker`. Uppercase: `pgvector`, `pgmq`, `pgtap`, `postgres`. Only `splinter` enforces it with a `.sqlfluff` (`capitalisation_policy = lower` for keywords, literals and types, 4-space indent). Our rule: one choice per repo, written in a config file.
- **Security tests with a hostile role.** Only `pgmq`: creates a role that puts functions with the same name in the `public` schema and verifies that none runs (`test/sql/security_search_path.sql`). To copy for every function with privileges.
- **Checks as data.** Only `splinter` writes every lint as a view with the same columns (`name`, `title`, `level`, `facing`, `categories`, `description`, `detail`, `remediation`, `metadata`, `cache_key`).
- **pgTAP.** Used by `pgtap` itself and `supabase-postgres`. The others test with expected output.

## 4. Anti-patterns: how not to write it

All examples in this section are **ours, not from a repo**. The rationale for each rule comes from the patterns above and, where applicable, from the `splinter` lint that catches it.

**A1. Timestamp without time zone, `serial` key, text with made-up limit.** Our example, not from a repo.

How not to write it:
```sql
create table orders (
  id serial primary key,
  created_at timestamp default now(),
  note varchar(255)
);
```
How to write it (P4, P5):
```sql
create table orders (
  id bigint primary key generated always as identity,
  created_at timestamptz not null default now(),
  note text check (length(note) <= 2000)
);
alter table orders enable row level security;
```

**A2. `security definer` without `search_path`.** Lint 0011 from `splinter` catches this. Our example, not from a repo.

How not to write it:
```sql
create function app.close_order(p_id bigint) returns void
language plpgsql security definer as $$
begin update orders set closed = true where id = p_id; end $$;
```
How to write it (P6):
```sql
create function app.close_order(p_id bigint) returns void
language plpgsql security definer
set search_path = pg_catalog, pg_temp as $$
begin update public.orders set closed = true where id = p_id; end $$;
revoke execute on function app.close_order(bigint) from public;
```

**A3. Table in an exposed schema without RLS.** Lint 0013. Our example, not from a repo.

How not to write it:
```sql
create table public.notes (id bigint primary key, body text);
```
How to write it (P7):
```sql
create table public.notes (id bigint primary key, body text);
alter table public.notes enable row level security;
create policy notes_owner on public.notes for select using (owner_id = (select auth.uid()));
```

**A4. Regular index on a live table.** Our example, not from a repo.

How not to write it:
```sql
create index orders_customer_idx on orders (customer_id);
```
How to write it (P11, in a non-transactional file):
```sql
create index concurrently if not exists orders_customer_idx on orders (customer_id);
```

**A5. Foreign key that scans the whole table immediately.** Our example, not from a repo.

How not to write it:
```sql
alter table orders add constraint orders_customer_fk
  foreign key (customer_id) references customers (id);
```
How to write it (P2, P11):
```sql
set local lock_timeout = '3s';
alter table orders add constraint orders_customer_fk
  foreign key (customer_id) references customers (id) not valid;
-- next migration
alter table orders validate constraint orders_customer_fk;
create index concurrently orders_customer_idx on orders (customer_id);
```

**A6. Foreign key without a covering index.** Lint 0001. Our example, not from a repo.

How not to write it: `references customers (id)` and no index on `customer_id`. Every `delete` on `customers` scans all of `orders`.
How to write it: the index from example A5, in the same migration series.

**A7. Hand-concatenated dynamic SQL.** Our example, not from a repo.

How not to write it:
```sql
execute 'select * from ' || p_table || ' where name = ''' || p_name || '''';
```
How to write it (P10):
```sql
execute format('select * from %I where name = %L', p_table, p_name);
```

**A8. Rewriting an already-applied migration.** Our example, not from a repo. How not to write it: open `20261001_orders.sql` after merge and change a column. How to write it (P1): a new file, `20261008_orders_note_text.sql`, with the fix and its `migrate:down`.

**A9. Policy that filters nothing or re-evaluates per row.** Lint 0024 and 0003. Our example, not from a repo.

How not to write it:
```sql
create policy anyone_updates on public.notes for update using (true);
create policy mine on public.notes for select using (owner_id = auth.uid());
```
How to write it:
```sql
create policy mine on public.notes for select using (owner_id = (select auth.uid()));
```

**A10. Extension in the `public` schema.** Lint 0014. Our example, not from a repo.

How not to write it: `create extension pg_trgm;` without schema. How to write it: `create extension pg_trgm with schema extensions;`.

## 5. Proposed automated checks

All can be done with `grep`, `awk`, `psql` on a test Postgres, or with scripts already in the repo. No new dependency is installed. Where a missing tool is needed, the line says so.

| Code | What it measures | Tool | Threshold | Where it runs |
|---|---|---|---|---|
| PG-01 | A migration already in the main branch does not change (`git diff --name-status origin/main -- <migrations folder>` shows no `M` or `D`) | `git` and `grep` | 0 changed files | pre-commit and gate |
| PG-02 | No `timestamp` without time zone, `serial`, `bigserial`, `money`, `char(n)` in new migrations | `grep -E` on added files | 0 lines | pre-commit and gate |
| PG-03 | `create index` on existing table without `concurrently` (and no `concurrently` inside a transaction) | `grep` and `awk` per file | 0 lines, except `-- safe: new table` comment | gate |
| PG-04 | `add constraint ... foreign key` or `check` without `not valid` on existing table, and `validate constraint` in a separate file | `grep` | 0 lines, except `-- safe: new table` | gate |
| PG-05 | Risky operations (`drop column`, `rename`, `alter column ... type`, `add column ... not null default` with volatile default) called out in a `-- reviewed:` comment | `grep` | 0 without comment | gate and review |
| PG-06 | Every `security definer` function has `set search_path` | `awk` on files; on test DB the query from splinter lint 0011 | 0 functions | gate; splinter lint is a proposal, needs approval to copy it |
| PG-07 | Every `create table` in an exposed schema has `enable row level security` in the same file; on test DB `pg_class.relrowsecurity` | `awk` and `psql` | 0 tables | gate |
| PG-08 | Every foreign key has an index (lint 0001), every table has a primary key (lint 0004) | query on `pg_catalog` in `psql` on test DB | 0 rows | gate |
| PG-09 | Every new migration has a SQL test that ends with `rollback` | script comparing file names | 100% | gate |
| PG-10 | Migrations apply from scratch and `pg_dump --schema-only` result equals the result of upgrading from the previous version (as `pgmq` does) | `psql`, `pg_dump`, `diff` on test DB | empty diff | gate before release |
| PG-11 | Migrations that lock rows start with `set local lock_timeout` | `grep` | 100% | gate |
| PG-12 | No `execute` with `||` on external values; an internal identifier concatenated is annotated with `-- safe: <reason>` | `grep -E 'execute .*\|\|'` | 0 lines without `-- safe:` | pre-commit |
| PG-13 | Every new table in the public schema has `comment on table` | `grep` | warning, then 100% | review |
| PG-14 | SQL keywords follow a single convention per repo, in a `.sqlfluff` file | `sqlfluff lint` (proposal, needs approval: not installed) | 0 errors | CI, only after approval |

## 6. Where to read the actual files

Local study folders: `~/.cache/scuola-repo/<folder>` (read-only, never executed). Repo links are in the table at point 2.

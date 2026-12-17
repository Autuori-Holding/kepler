-- Near-duplicate detection for Brain notes: 64-bit SimHash of title and content,
-- computed by the control plane on every write.
ALTER TABLE scoped_brain_entries
    ADD COLUMN IF NOT EXISTS simhash BIGINT;

CREATE INDEX IF NOT EXISTS idx_scoped_brain_entries_active_scope
    ON scoped_brain_entries (organization_id, scope, status);

-- Semantic search is optional. Images without pgvector (postgres:16-alpine) skip the
-- extension and the embedding column instead of failing the migration.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
        BEGIN
            CREATE EXTENSION IF NOT EXISTS vector;
        EXCEPTION WHEN OTHERS THEN
            RAISE NOTICE 'pgvector extension was not enabled: %', SQLERRM;
        END;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        EXECUTE 'ALTER TABLE scoped_brain_entries ADD COLUMN IF NOT EXISTS embedding vector(384)';
        BEGIN
            EXECUTE 'CREATE INDEX IF NOT EXISTS idx_scoped_brain_entries_embedding_hnsw
                     ON scoped_brain_entries USING hnsw (embedding vector_cosine_ops)';
        EXCEPTION WHEN OTHERS THEN
            RAISE NOTICE 'pgvector index was not created: %', SQLERRM;
        END;
    END IF;
END
$$;

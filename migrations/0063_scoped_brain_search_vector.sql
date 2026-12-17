-- Relevance search for scoped brain entries: a weighted full-text vector (title A, tags B, body C)
-- kept by the database, so ranking needs no application code and no extension.
-- 'simple' keeps Italian and English notes searchable without a wrong stemmer.
ALTER TABLE scoped_brain_entries
    ADD COLUMN IF NOT EXISTS search_vector tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
        setweight(to_tsvector('simple', coalesce(tags::text, '')), 'B') ||
        setweight(to_tsvector('simple', coalesce(content, '')), 'C')
    ) STORED;

CREATE INDEX IF NOT EXISTS idx_scoped_brain_entries_search
    ON scoped_brain_entries USING GIN (search_vector);

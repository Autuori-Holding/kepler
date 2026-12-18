-- Hub phase C: every review stores the reviewer's 1-10 score and the reviewer model.
ALTER TABLE task_reviews
    ADD COLUMN IF NOT EXISTS score INTEGER CHECK (score IS NULL OR score BETWEEN 1 AND 10),
    ADD COLUMN IF NOT EXISTS reviewer_model TEXT;

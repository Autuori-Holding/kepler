-- Each conversation in the chat keeps its own memory.
--
-- Without this every turn of a project shares one thread, so a new conversation starts with the
-- previous one still in the model's context. A null value is the project's old single thread.
ALTER TABLE orchestrator_turns ADD COLUMN conversation_id TEXT;

CREATE INDEX idx_orchestrator_turns_conversation
    ON orchestrator_turns (organization_id, conversation_id, created_at)
    WHERE conversation_id IS NOT NULL;

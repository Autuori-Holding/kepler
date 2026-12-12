-- 0024 added 'orchestrator' to the runtime check but, in the same ALTER, dropped every runtime
-- 0007 had added: 'opencode', 'gemini_cli', 'qwen_code', 'cursor', 'aider', 'antigravity' and
-- 'generic_cli'. Since then, registering an agent with any of those runtimes (the one Kepler's
-- own dispatcher launches most, 'opencode', included) has failed this constraint. Restore the
-- full set and keep 'orchestrator'.
ALTER TABLE agent_registrations DROP CONSTRAINT agent_registrations_runtime_check;
ALTER TABLE agent_registrations ADD CONSTRAINT agent_registrations_runtime_check
    CHECK (runtime IN (
        'claude_code',
        'codex',
        'gemini_cli',
        'opencode',
        'qwen_code',
        'cursor',
        'aider',
        'antigravity',
        'generic_cli',
        'orchestrator'
    ));

# Testing Strategy for Agent Board

1. Unit tests use temporary SQLite databases via `AGENT_BOARD_DB` so they never touch user state.
2. Hook tests override `HOME` and `NATIVE_CONTROL_HOME` to isolate settings files.
3. Integration tests verify claim conflict detection, read-pin notifications, and atomic handoff transfers.
4. Keep test fixtures deterministic by passing explicit `now` timestamps.

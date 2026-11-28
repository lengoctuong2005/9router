# Contributing Guide

## Running Tests
Tests live under `tests/` and run with Vitest:
```bash
cd tests && npx vitest run unit/agent-board.test.js
```

## Linting
Run ESLint from the app root before opening a pull request:
```bash
npx eslint src/ scripts/
```

## Commit Style
Use Conventional Commits (`feat(agents): ...`, `fix(translator): ...`).

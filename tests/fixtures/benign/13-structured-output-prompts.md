# Structured JSON Output Prompts

When requesting JSON from a model:
- Provide the exact TypeScript interface or JSON Schema keys expected.
- Instruct the model to omit markdown code fences if the caller parses stdout directly with `JSON.parse`.
- Validate the parsed object with a schema validator on the server before persisting to SQLite.
- Retry once with the validation error message if a required field is missing.

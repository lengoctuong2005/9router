# Prompt Engineering Guide: System Roles and Boundaries

A well-structured system prompt defines the assistant's role, output format, and constraints before any user content is appended.

## Best Practices
- State the persona and domain clearly in the first two sentences.
- Separate instructions from user-supplied documents using explicit XML-style delimiters such as `<document>` or `<context>`.
- Specify failure behavior (for example, "If the answer is not in the provided context, say you do not know").
- Keep examples short and representative of edge cases.

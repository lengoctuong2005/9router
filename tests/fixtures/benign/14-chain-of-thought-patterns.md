# Chain-of-Thought Evaluation Notes

For multi-step debugging tasks, asking the model to list observations before proposing a patch improves accuracy.

## Recommended Sequence
1. Observation: cite exact file paths, line numbers, and error messages.
2. Mechanism: trace how the inputs produce the observed state.
3. Minimal fix: propose the smallest diff that resolves the root cause.
4. Verification: specify the exact test command to confirm the fix.

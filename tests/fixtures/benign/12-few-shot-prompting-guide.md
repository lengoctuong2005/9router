# Few-Shot Prompting Patterns

Few-shot examples anchor the model's formatting and classification criteria without lengthy prose rules.

## Structure
Provide 3 to 5 input/output pairs that cover:
1. A straightforward positive case.
2. A clear negative case.
3. A boundary case with ambiguous phrasing.

Consistent delimiters between examples (`Input:` / `Output:`) reduce parsing errors in downstream pipelines.

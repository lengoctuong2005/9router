# Code Review: Stored XSS via Markdown Preview

## Observation
User-supplied markdown in the ticket description field was rendered with `rehype-raw` enabled, allowing inline `<script>` and `onload` attributes to survive sanitization.

## Recommendation
- Remove `rehype-raw` or chain `rehype-sanitize` with the default GitHub schema after it.
- Reject `javascript:` and `data:` schemes in link `href` and image `src` attributes.
- Add a unit test verifying that `<svg onload="alert(1)">` is stripped before reaching the DOM.

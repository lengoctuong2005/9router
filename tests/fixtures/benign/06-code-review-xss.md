# Code Review: Fixing Reflected XSS in Dashboard Search

## Finding
In `SearchResults.jsx`, the query parameter `q` was previously injected into `dangerouslySetInnerHTML` to highlight matching terms. An attacker could craft a URL with `<img src=x onerror=alert(1)>` to execute arbitrary JavaScript in the operator's browser.

## Fix
Replace `dangerouslySetInnerHTML` with a pure React text-splitting helper that renders `<mark>` elements using JSX text nodes:

```jsx
function Highlight({ text, query }) {
  if (!query) return text;
  const parts = text.split(new RegExp(`(${escapeRegExp(query)})`, "gi"));
  return parts.map((part, i) =>
    part.toLowerCase() === query.toLowerCase() ? <mark key={i}>{part}</mark> : part
  );
}
```

React escapes text children automatically, eliminating the XSS vector.

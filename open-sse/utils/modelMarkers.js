// Claude Code appends a bracketed context marker to the model name when the
// 1M-context beta is toggled on: `claude-opus-5` becomes `claude-opus-5[1m]`.
// The marker is a client-side annotation, not part of any model id: it never
// matches a combo name, an alias or a `provider/model` pair, so a request that
// carries it dies at model resolution with "Invalid model format".
//
// The capability itself travels in the `anthropic-beta: context-1m-2025-08-07`
// header, which is forwarded untouched — stripping the marker is enough to let
// the request route normally and still reach the upstream as a 1M request.

const CONTEXT_MARKER = /\[1m\]$/i;
const TRAILING_MARKER = /\[(1m|l[0-4]|smart)\]$/i;

// Returns { model, contextMarker } — contextMarker is null when there is none.
export function stripModelContextMarker(modelStr) {
  if (typeof modelStr !== "string") return { model: modelStr, contextMarker: null };
  const trimmed = modelStr.trim();
  const match = trimmed.match(CONTEXT_MARKER);
  if (!match) return { model: modelStr, contextMarker: null };
  return { model: trimmed.slice(0, -match[0].length), contextMarker: match[0].slice(1, -1).toLowerCase() };
}

export function parseModelMarkers(modelStr) {
  if (typeof modelStr !== "string") {
    return { model: modelStr, contextMarker: null, gearMarker: null, smartMarker: false };
  }
  let current = modelStr.trim();
  let contextMarker = null;
  let gearMarker = null;
  let smartMarker = false;
  let matchedAny = false;

  while (true) {
    const match = current.match(TRAILING_MARKER);
    if (!match) break;
    matchedAny = true;
    const token = match[1].toLowerCase();
    if (token === "1m") {
      contextMarker = "1m";
    } else if (token === "smart") {
      smartMarker = true;
    } else {
      gearMarker = token.toUpperCase();
    }
    current = current.slice(0, -match[0].length);
  }

  return {
    model: matchedAny ? current : modelStr,
    contextMarker,
    gearMarker,
    smartMarker,
  };
}

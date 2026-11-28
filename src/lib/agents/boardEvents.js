const MAX_SUBSCRIBERS = 64;

function getBus() {
  if (!globalThis.__9routerAgentBoardBus) {
    globalThis.__9routerAgentBoardBus = {
      rev: 1,
      lastEventAt: 0,
      listeners: new Set(),
    };
  }
  return globalThis.__9routerAgentBoardBus;
}

export function getBoardRev() {
  return getBus().rev;
}

export function emitBoardEvent({ action, projectRoot = "", sessionId = "" } = {}) {
  const bus = getBus();
  bus.rev += 1;
  bus.lastEventAt = Date.now();
  const payload = {
    rev: bus.rev,
    action: action || "update",
    projectRoot,
    sessionId,
    ts: bus.lastEventAt,
  };
  for (const listener of [...bus.listeners]) {
    try {
      listener(payload);
    } catch {
      bus.listeners.delete(listener);
    }
  }
  return payload;
}

export function subscribeBoardEvents(listener) {
  if (typeof listener !== "function") return () => {};
  const bus = getBus();
  if (bus.listeners.size >= MAX_SUBSCRIBERS) {
    const oldest = bus.listeners.values().next().value;
    if (oldest) {
      bus.listeners.delete(oldest);
      try {
        oldest({ evicted: true });
      } catch {
      }
    }
  }
  bus.listeners.add(listener);
  return () => {
    bus.listeners.delete(listener);
  };
}

export function getSubscriberCount() {
  return getBus().listeners.size;
}

export function resetBoardEventsForTest() {
  const bus = getBus();
  bus.rev = 1;
  bus.lastEventAt = 0;
  bus.listeners.clear();
}

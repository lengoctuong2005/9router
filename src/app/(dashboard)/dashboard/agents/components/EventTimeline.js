"use client";

import PropTypes from "prop-types";
import { Badge, Card } from "@/shared/components";
import {
  formatClockTime,
  formatRelativeTime,
  getHarnessLabel,
  OP_META,
  shortPath,
} from "./boardUtils";

export default function EventTimeline({ events, now }) {
  return (
    <Card
      title="Event Timeline"
      subtitle={`Latest ${events.length} file ${events.length === 1 ? "operation" : "operations"}`}
      icon="history"
      padding="md"
    >
      {events.length === 0 ? (
        <div className="py-8 text-center text-sm text-text-muted">
          No file events recorded yet.
        </div>
      ) : (
        <div className="space-y-2 max-h-[360px] overflow-y-auto custom-scrollbar pr-1">
          {events.map((ev, idx) => {
            const opMeta = OP_META[ev.op] || {
              label: ev.op || "op",
              variant: "default",
              icon: "description",
            };
            const sid = ev.session_id || ev.sessionId || "unknown";
            return (
              <div
                key={ev.id ?? `${sid}-${ev.path}-${ev.ts}-${idx}`}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-2 rounded-[10px] bg-bg border border-border-subtle"
              >
                <div className="flex items-start sm:items-center gap-2.5 min-w-0">
                  <Badge variant={opMeta.variant} size="sm" icon={opMeta.icon}>
                    {opMeta.label}
                  </Badge>
                  <div className="min-w-0">
                    <code className="text-xs font-mono text-text-main break-all block" title={ev.path}>
                      {shortPath(ev.path, ev.project_root || "")}
                    </code>
                    <div className="flex items-center gap-2 flex-wrap text-[11px] text-text-muted mt-0.5">
                      <span>{getHarnessLabel(ev.harness)}</span>
                      <span className="font-mono">({sid.slice(0, 12)})</span>
                      {ev.tool && <span>via {ev.tool}</span>}
                      {Number(ev.lines_changed) > 0 && (
                        <span>· {ev.lines_changed} lines</span>
                      )}
                    </div>
                  </div>
                </div>
                <div className="text-[11px] text-text-muted whitespace-nowrap shrink-0">
                  <span>{formatRelativeTime(ev.ts, now)}</span>
                  <span className="mx-1">·</span>
                  <span className="font-mono">{formatClockTime(ev.ts)}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

EventTimeline.propTypes = {
  events: PropTypes.array.isRequired,
  now: PropTypes.number.isRequired,
};

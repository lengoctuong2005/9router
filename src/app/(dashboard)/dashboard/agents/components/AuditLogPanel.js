"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Badge, Button, Card } from "@/shared/components";
import { formatClockTime, formatRelativeTime, projectLabel, safeJsonParse } from "./boardUtils";

export default function AuditLogPanel({ auditEvents, onAction, now }) {
  const [exporting, setExporting] = useState(false);
  const events = Array.isArray(auditEvents) ? auditEvents : [];

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    let payload = {
      exportedAt: Date.now(),
      count: events.length,
      events: events.map((e) => ({
        ...e,
        details: e.details || safeJsonParse(e.details_json, {}),
      })),
    };

    if (onAction) {
      const res = await onAction({ action: "audit.export" });
      if (res.ok && res.data && Array.isArray(res.data.events)) {
        payload = res.data;
      }
    }

    try {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `agent-board-audit-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  return (
    <Card
      title="Audit Log"
      subtitle={`${events.length} recorded governance ${events.length === 1 ? "event" : "events"}`}
      icon="policy"
      padding="md"
      action={
        <Button
          type="button"
          variant="secondary"
          size="sm"
          icon="download"
          loading={exporting}
          onClick={handleExport}
        >
          Export JSON
        </Button>
      }
    >
      {events.length === 0 ? (
        <div className="py-8 text-center text-sm text-text-muted">
          No audit events recorded yet.
        </div>
      ) : (
        <div className="overflow-x-auto max-h-[340px] overflow-y-auto custom-scrollbar">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-border-subtle text-text-muted uppercase tracking-wider">
                <th scope="col" className="py-2 pr-4 font-semibold">Time</th>
                <th scope="col" className="py-2 pr-4 font-semibold">Action</th>
                <th scope="col" className="py-2 pr-4 font-semibold">Actor</th>
                <th scope="col" className="py-2 pr-4 font-semibold">Session</th>
                <th scope="col" className="py-2 pr-4 font-semibold">Project</th>
                <th scope="col" className="py-2 font-semibold">Details</th>
              </tr>
            </thead>
            <tbody>
              {events.map((ev, idx) => {
                const detailsObj = ev.details || safeJsonParse(ev.details_json, {});
                const detailsText =
                  detailsObj && typeof detailsObj === "object" && Object.keys(detailsObj).length > 0
                    ? JSON.stringify(detailsObj)
                    : "—";
                return (
                  <tr
                    key={ev.id ?? `${ev.action}-${ev.ts}-${idx}`}
                    className="border-b border-border-subtle last:border-b-0 hover:bg-surface-2/50"
                  >
                    <td className="py-2 pr-4 whitespace-nowrap text-text-muted">
                      <span>{formatRelativeTime(ev.ts, now)}</span>
                      <span className="mx-1">·</span>
                      <span className="font-mono">{formatClockTime(ev.ts)}</span>
                    </td>
                    <td className="py-2 pr-4 whitespace-nowrap">
                      <Badge variant="info" size="sm">
                        {ev.action || "unknown"}
                      </Badge>
                    </td>
                    <td className="py-2 pr-4 whitespace-nowrap font-medium text-text-main">
                      {ev.actor || "system"}
                    </td>
                    <td className="py-2 pr-4 whitespace-nowrap font-mono text-text-muted">
                      {ev.session_id ? String(ev.session_id).slice(0, 14) : "—"}
                    </td>
                    <td className="py-2 pr-4 whitespace-nowrap text-text-muted" title={ev.project_root || ""}>
                      {ev.project_root ? projectLabel(ev.project_root) : "Global"}
                    </td>
                    <td className="py-2 font-mono text-text-muted max-w-[280px] truncate" title={detailsText}>
                      {detailsText}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

AuditLogPanel.propTypes = {
  auditEvents: PropTypes.array,
  onAction: PropTypes.func,
  now: PropTypes.number.isRequired,
};

"use client";

import PropTypes from "prop-types";
import { Badge, Card } from "@/shared/components";
import { cn } from "@/shared/utils/cn";
import { shortPath } from "./boardUtils";

export default function DriftPanel({ drift, selectedProject }) {
  const unclaimedEdits = Array.isArray(drift?.unclaimed_edit) ? drift.unclaimed_edit : [];
  const phantomClaims = Array.isArray(drift?.phantom_claim) ? drift.phantom_claim : [];
  const externalCollisions = Array.isArray(drift?.external_collision) ? drift.external_collision : [];
  const toolGenerated = Array.isArray(drift?.tool_generated) ? drift.tool_generated : [];
  const scopeCreep = Boolean(drift?.scope_creep);
  const scopeCreepPercent = Number(drift?.scopeCreepPercent || 0);
  const scopeCreepThreshold = Number(drift?.scopeCreepThresholdPercent || 30);

  const totalAlerts =
    unclaimedEdits.length +
    phantomClaims.length +
    externalCollisions.length +
    (scopeCreep ? 1 : 0);

  return (
    <Card
      title="Drift Report"
      subtitle={
        totalAlerts === 0
          ? "No drift anomalies detected across active claims"
          : `${totalAlerts} drift ${totalAlerts === 1 ? "signal" : "signals"} across 4 categories`
      }
      icon="compare_arrows"
      padding="md"
    >
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
        <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-text-main">Unclaimed Edits</span>
            <Badge
              variant={unclaimedEdits.length > 0 ? "warning" : "success"}
              size="sm"
              icon={unclaimedEdits.length > 0 ? "edit_off" : "check_circle"}
            >
              {unclaimedEdits.length}
            </Badge>
          </div>
          {unclaimedEdits.length === 0 ? (
            <p className="text-xs text-text-muted">All agent edits match claimed paths.</p>
          ) : (
            <ul className="space-y-1 max-h-[140px] overflow-y-auto custom-scrollbar">
              {unclaimedEdits.map((p) => (
                <li key={p} className="text-[11px] font-mono text-text-main break-all" title={p}>
                  {shortPath(p, selectedProject)}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-text-main">Phantom Claims</span>
            <Badge
              variant={phantomClaims.length > 0 ? "info" : "success"}
              size="sm"
              icon={phantomClaims.length > 0 ? "checklist" : "check_circle"}
            >
              {phantomClaims.length}
            </Badge>
          </div>
          {phantomClaims.length === 0 ? (
            <p className="text-xs text-text-muted">No untouched planned claims.</p>
          ) : (
            <ul className="space-y-1 max-h-[140px] overflow-y-auto custom-scrollbar">
              {phantomClaims.map((p) => (
                <li key={p} className="text-[11px] font-mono text-text-main break-all" title={p}>
                  {shortPath(p, selectedProject)}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div
          className={cn(
            "p-3 rounded-[10px] border space-y-2 min-w-0",
            externalCollisions.length > 0
              ? "border-red-500/40 bg-red-500/5"
              : "border-border-subtle bg-bg"
          )}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-text-main">External Collisions</span>
            <Badge
              variant={externalCollisions.length > 0 ? "error" : "success"}
              size="sm"
              icon={externalCollisions.length > 0 ? "sync_problem" : "check_circle"}
            >
              {externalCollisions.length}
            </Badge>
          </div>
          {externalCollisions.length === 0 ? (
            <p className="text-xs text-text-muted">No out-of-band hash mismatches.</p>
          ) : (
            <ul className="space-y-1.5 max-h-[140px] overflow-y-auto custom-scrollbar">
              {externalCollisions.map((item, idx) => (
                <li key={`${item.path}-${item.sessionId}-${idx}`} className="text-[11px] space-y-0.5">
                  <div className="font-mono text-text-main break-all" title={item.path}>
                    {shortPath(item.path, selectedProject)}
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap text-text-muted">
                    {item.human_edited && (
                      <Badge variant="warning" size="sm" icon="person">
                        human_edited
                      </Badge>
                    )}
                    {item.baseHash && item.preHash && (
                      <span className="font-mono">
                        {String(item.baseHash).slice(0, 7)} → {String(item.preHash).slice(0, 7)}
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div
          className={cn(
            "p-3 rounded-[10px] border space-y-2 min-w-0",
            scopeCreep
              ? "border-amber-500/40 bg-amber-500/5"
              : "border-border-subtle bg-bg"
          )}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-text-main">Scope Creep</span>
            <Badge
              variant={scopeCreep ? "warning" : "success"}
              size="sm"
              icon={scopeCreep ? "trending_up" : "verified"}
            >
              {scopeCreepPercent}%
            </Badge>
          </div>
          <p className="text-xs text-text-muted">
            {scopeCreep
              ? `Exceeded ${scopeCreepThreshold}% threshold for edits outside claimed files.`
              : `Within ${scopeCreepThreshold}% threshold.`}
          </p>
          {toolGenerated.length > 0 && (
            <div className="text-[11px] text-text-muted">
              {toolGenerated.length} tool-generated {toolGenerated.length === 1 ? "file" : "files"} excluded
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}

DriftPanel.propTypes = {
  drift: PropTypes.object,
  selectedProject: PropTypes.string,
};

"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Badge, Button, Card, ConfirmModal } from "@/shared/components";
import { cn } from "@/shared/utils/cn";
import { formatClockTime, formatRelativeTime } from "./boardUtils";

export default function ShadowBackupsPanel({ shadowBackups, onAction, now }) {
  const [confirmBackup, setConfirmBackup] = useState(null);
  const [restoring, setRestoring] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const backups = Array.isArray(shadowBackups) ? shadowBackups : [];

  const handleConfirmRestore = async () => {
    if (!confirmBackup || restoring || !onAction) return;
    setRestoring(true);
    setFeedback(null);
    const res = await onAction({
      action: "shadow.restore",
      id: confirmBackup.id,
    });
    setRestoring(false);
    setConfirmBackup(null);
    if (res.ok) {
      setFeedback({ type: "success", text: `Restored shadow backup ${confirmBackup.id}.` });
    } else {
      setFeedback({ type: "error", text: res.error || "Failed to restore shadow backup." });
    }
  };

  return (
    <>
      <Card
        title="Shadow Backups"
        subtitle={`${backups.length} pre-destructive ${backups.length === 1 ? "snapshot" : "snapshots"}`}
        icon="settings_backup_restore"
        padding="md"
      >
        {feedback && (
          <div
            role={feedback.type === "error" ? "alert" : "status"}
            className={cn(
              "mb-3 px-3 py-2 rounded-[10px] border text-xs flex items-center justify-between gap-2",
              feedback.type === "error"
                ? "border-red-500/40 bg-red-500/10 text-red-500"
                : "border-green-500/40 bg-green-500/10 text-green-600 dark:text-green-400"
            )}
          >
            <span>{feedback.text}</span>
            <button type="button" onClick={() => setFeedback(null)} className="text-xs underline cursor-pointer">
              Dismiss
            </button>
          </div>
        )}

        {backups.length === 0 ? (
          <div className="py-8 text-center text-sm text-text-muted">
            No shadow backups recorded yet.
          </div>
        ) : (
          <div className="space-y-2 max-h-[320px] overflow-y-auto custom-scrollbar pr-1">
            {backups.map((backup) => {
              const files = Array.isArray(backup.files) ? backup.files : [];
              const ts = backup.createdAt || backup.ts;
              return (
                <div
                  key={backup.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-3 py-2.5 rounded-[10px] bg-bg border border-border-subtle"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <code className="text-xs font-mono font-semibold text-text-main">
                        {backup.id}
                      </code>
                      <Badge variant="info" size="sm" icon="inventory_2">
                        {files.length} {files.length === 1 ? "file" : "files"}
                      </Badge>
                      {backup.date && (
                        <Badge variant="default" size="sm">
                          {backup.date}
                        </Badge>
                      )}
                      <span className="text-[11px] text-text-muted">
                        {formatRelativeTime(ts, now)} · {formatClockTime(ts)}
                      </span>
                    </div>
                    {files.length > 0 && (
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {files.slice(0, 4).map((f, idx) => (
                          <code
                            key={`${f.originalPath || f}-${idx}`}
                            className="px-1.5 py-0.5 rounded bg-surface-2 text-[11px] font-mono text-text-muted break-all"
                          >
                            {f.originalPath || String(f)}
                          </code>
                        ))}
                        {files.length > 4 && (
                          <span className="text-[11px] text-text-muted">
                            +{files.length - 4} more
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {onAction && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      icon="restore"
                      onClick={() => setConfirmBackup(backup)}
                      className="shrink-0"
                    >
                      Restore
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <ConfirmModal
        isOpen={Boolean(confirmBackup)}
        onClose={() => !restoring && setConfirmBackup(null)}
        onConfirm={handleConfirmRestore}
        title="Restore Shadow Backup"
        message={
          confirmBackup
            ? `Restore ${(confirmBackup.files || []).length} file(s) from backup ${confirmBackup.id}? Existing files at those paths will be overwritten.`
            : ""
        }
        confirmText="Restore Files"
        cancelText="Cancel"
        variant="warning"
        loading={restoring}
      />
    </>
  );
}

ShadowBackupsPanel.propTypes = {
  shadowBackups: PropTypes.array,
  onAction: PropTypes.func,
  now: PropTypes.number.isRequired,
};

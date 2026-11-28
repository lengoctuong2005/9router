"use client";

import { useState } from "react";
import { Button, Card } from "@/shared/components";
import { getSessionId } from "./flightRecorderModel";

const field = "w-full rounded border border-border-subtle bg-bg px-2 py-1.5 text-sm";

async function requestRecorder(path, body) {
  const response = await fetch(`/api/flight-recorder${path}`, {
    cache: "no-store",
    ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : `HTTP ${response.status}`);
  return data;
}

export default function RecorderActions({ session }) {
  const sessionId = getSessionId(session);
  const [model, setModel] = useState(session?.model || "");
  const [taskContext, setTaskContext] = useState("");
  const [result, setResult] = useState("");
  const [backupId, setBackupId] = useState("");
  const [preview, setPreview] = useState(null);
  const [autoRouteEnabled, setAutoRouteEnabled] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function run(action) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try { setMessage(await action()); }
    catch (err) { setMessage(err.message || "Không thể kết nối Flight Recorder."); }
    finally { setBusy(false); }
  }
  return <Card title="Công cụ phiên" padding="sm">
    <div className="space-y-4 text-xs text-text-main" aria-busy={busy}>
      <fieldset disabled={busy || !sessionId} className="space-y-2">
        <legend className="font-semibold">Ghi kết quả đã kiểm tra</legend>
        {!sessionId && <p>Chọn phiên trước khi gửi kết quả.</p>}
        <label className="block">Model đã dùng<input className={field} value={model} maxLength={120} onChange={e => setModel(e.target.value)} /></label>
        <label className="block">Loại tác vụ<input className={field} value={taskContext} maxLength={64} placeholder="Ví dụ: code-review" onChange={e => setTaskContext(e.target.value)} /></label>
        <label className="block">Kết quả<select className={field} value={result} onChange={e => setResult(e.target.value)}>
          <option value="">Chọn kết quả</option><option value="pass">Đạt</option><option value="partial">Đạt một phần</option><option value="fail">Không đạt</option>
        </select></label>
        <Button size="sm" variant="secondary" disabled={!sessionId || !model.trim() || !result || busy} onClick={() => run(async () => {
          const data = await requestRecorder("", { sessionId, model: model.trim(), verifiedResult: result, ...(taskContext.trim() ? { taskContext: taskContext.trim() } : {}) });
          if (!data.recorded) throw new Error("Kết quả chưa được lưu.");
          setResult(""); return "Đã lưu kết quả kiểm chứng của phiên.";
        })}>Ghi kết quả</Button>
      </fieldset>
      <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(async () => {
        const query = taskContext.trim() ? `?taskContext=${encodeURIComponent(taskContext.trim())}` : "";
        const data = await requestRecorder(`/recommendations${query}`);
        setAutoRouteEnabled(Boolean(data.autoRouteEnabled));
        const scope = data.isAggregate ? "Tổng hợp mọi loại tác vụ" : `Theo loại tác vụ ${data.taskContext}`;
        const evidence = `${scope}: ${data.totalDistinctSessions} phiên đã đánh giá, tối thiểu ${data.minSessions} phiên mỗi model.`;
        const routeState = data.autoRouteEnabled ? "Chronos Auto-Route đang bật." : "Chronos Auto-Route đang tắt.";
        return data.recommendedModel ? `Đề xuất: ${data.recommendedModel}. ${evidence} ${routeState}` : `Chưa có đề xuất rõ ràng. ${evidence} ${routeState}`;
      })}>Xem đề xuất model</Button>
      {autoRouteEnabled !== null && (
        <p data-testid="chronos-auto-route-status">
          Chronos Auto-Route: {autoRouteEnabled ? "Đang bật" : "Đang tắt"}
        </p>
      )}
      <fieldset disabled={busy} className="space-y-2 border-t border-border-subtle pt-3">
        <legend className="font-semibold">Khôi phục từ bản sao lưu</legend>
        <p>Lấy mã bản sao trong mục Shadow Backups của Agent Board. Bản sao chỉ chứa những file đã được lưu.</p>
        <label className="block">Mã bản sao<input className={field} value={backupId} maxLength={16} onChange={e => { setBackupId(e.target.value.trim()); setPreview(null); setMessage(""); }} /></label>
        <Button size="sm" variant="secondary" disabled={busy || !/^[a-f0-9]{16}$/.test(backupId)} onClick={() => run(async () => {
          setPreview(null);
          const data = await requestRecorder("/restore", { mode: "preview", id: backupId });
          setPreview(data); return `Đã xem trước ${data.entries.length} file.`;
        })}>Xem trước</Button>
        {preview && <>
          <p>{preview.summary?.unchanged ?? 0} không đổi · {preview.summary?.conflict ?? 0} xung đột · {preview.summary?.unknown ?? 0} chưa xác minh</p>
          <Button size="sm" variant="secondary" disabled={busy || !preview.entries?.length} onClick={() => run(async () => {
            const data = await requestRecorder("/restore", { mode: "copy", id: backupId, confirm: true });
            setPreview(null); return `Đã tạo bản sao tại ${data.outputDir}. File gốc không đổi.`;
          })}>Xác nhận tạo bản sao riêng</Button>
        </>}
      </fieldset>
      <p role="status" aria-live="polite">{message}</p>
    </div>
  </Card>;
}

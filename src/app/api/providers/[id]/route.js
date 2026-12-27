import { NextResponse } from "next/server";
import {
  getProviderConnectionById,
  getProxyPoolById,
  updateProviderConnection,
  deleteProviderConnection,
} from "@/models";
import { toProviderConnectionResponse, usesAwsCredentialForm } from "@/lib/providerConnectionResponse";
import { unquarantineProvider } from "@/lib/providers/healthHeatmap";

function normalizeProxyConfig(body = {}) {
  const hasAnyProxyField =
    Object.prototype.hasOwnProperty.call(body, "connectionProxyEnabled") ||
    Object.prototype.hasOwnProperty.call(body, "connectionProxyUrl") ||
    Object.prototype.hasOwnProperty.call(body, "connectionNoProxy");

  if (!hasAnyProxyField) return { hasAnyProxyField: false };

  const enabled = body?.connectionProxyEnabled === true;
  const url = typeof body?.connectionProxyUrl === "string" ? body.connectionProxyUrl.trim() : "";
  const noProxy = typeof body?.connectionNoProxy === "string" ? body.connectionNoProxy.trim() : "";

  if (enabled && !url) {
    return {
      hasAnyProxyField: true,
      error: "Connection proxy URL is required when connection proxy is enabled",
    };
  }

  return {
    hasAnyProxyField: true,
    connectionProxyEnabled: enabled,
    connectionProxyUrl: url,
    connectionNoProxy: noProxy,
  };
}

async function normalizeProxyPoolUpdate(proxyPoolIdInput) {
  if (proxyPoolIdInput === undefined) {
    return { hasProxyPoolField: false, proxyPoolId: null };
  }

  if (proxyPoolIdInput === null || proxyPoolIdInput === "" || proxyPoolIdInput === "__none__") {
    return { hasProxyPoolField: true, proxyPoolId: null };
  }

  const proxyPoolId = String(proxyPoolIdInput).trim();
  if (!proxyPoolId) {
    return { hasProxyPoolField: true, proxyPoolId: null };
  }

  const proxyPool = await getProxyPoolById(proxyPoolId);
  if (!proxyPool) {
    return { hasProxyPoolField: true, error: "Proxy pool not found" };
  }

  return { hasProxyPoolField: true, proxyPoolId };
}

function shouldMergeProviderSpecificData(existing, incoming, hasLegacyProxy, hasProxyPoolField) {
  return existing !== undefined || incoming !== undefined || hasLegacyProxy || hasProxyPoolField;
}

// GET /api/providers/[id] - Get single connection
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    return NextResponse.json({ connection: toProviderConnectionResponse(connection) });
  } catch (error) {
    console.log("Error fetching connection:", error);
    return NextResponse.json({ error: "Failed to fetch connection" }, { status: 500 });
  }
}

// PUT /api/providers/[id] - Update connection
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const {
      name,
      priority,
      globalPriority,
      defaultModel,
      isActive,
      apiKey,
      testStatus,
      lastError,
      lastErrorAt,
      providerSpecificData
    } = body;

    const existing = await getProviderConnectionById(id);
    if (!existing) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    const proxyConfig = normalizeProxyConfig(body);
    if (proxyConfig.error) {
      return NextResponse.json({ error: proxyConfig.error }, { status: 400 });
    }

    const proxyPoolResult = await normalizeProxyPoolUpdate(body.proxyPoolId);
    if (proxyPoolResult.error) {
      return NextResponse.json({ error: proxyPoolResult.error }, { status: 400 });
    }

    const isManualReenable = isActive === true && existing.isActive === false;
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (priority !== undefined) updateData.priority = priority;
    if (globalPriority !== undefined) updateData.globalPriority = globalPriority;
    if (defaultModel !== undefined) updateData.defaultModel = defaultModel;
    if (isActive !== undefined) updateData.isActive = isActive;
    if (apiKey && existing.authType === "apikey") updateData.apiKey = apiKey;
    if (testStatus !== undefined) updateData.testStatus = testStatus;
    if (lastError !== undefined) updateData.lastError = lastError;
    if (lastErrorAt !== undefined) updateData.lastErrorAt = lastErrorAt;

    if (isManualReenable) {
      if (testStatus === undefined) updateData.testStatus = "active";
      if (lastError === undefined) updateData.lastError = null;
      if (lastErrorAt === undefined) updateData.lastErrorAt = null;
      updateData.errorCode = null;
      updateData.backoffLevel = 0;
      updateData.rateLimitedUntil = null;
      for (const key of Object.keys(existing)) {
        if (key.startsWith("modelLock_")) updateData[key] = null;
      }
    }

    if (
      providerSpecificData !== undefined &&
      providerSpecificData !== null &&
      (typeof providerSpecificData !== "object" || Array.isArray(providerSpecificData))
    ) {
      return NextResponse.json(
        { error: "providerSpecificData must be a plain object" },
        { status: 400 }
      );
    }

    if (
      isManualReenable ||
      shouldMergeProviderSpecificData(
        existing.providerSpecificData,
        providerSpecificData,
        proxyConfig.hasAnyProxyField,
        proxyPoolResult.hasProxyPoolField
      )
    ) {
      const incomingProviderSpecificData = { ...(providerSpecificData || {}) };
      const isAwsCredential = usesAwsCredentialForm(existing.provider);
      if (isAwsCredential && incomingProviderSpecificData.sessionToken === "") {
        delete incomingProviderSpecificData.sessionToken;
      }
      if (Object.prototype.hasOwnProperty.call(incomingProviderSpecificData, "note")) {
        const rawNote = incomingProviderSpecificData.note;
        if (rawNote !== null && typeof rawNote !== "string") {
          return NextResponse.json({ error: "Connection note must be a string" }, { status: 400 });
        }
        const trimmedNote = typeof rawNote === "string" ? rawNote.trim() : "";
        if (trimmedNote.length > 500) {
          return NextResponse.json(
            { error: "Connection note must be 500 characters or fewer" },
            { status: 400 }
          );
        }
        if (trimmedNote) {
          incomingProviderSpecificData.note = trimmedNote;
        } else {
          delete incomingProviderSpecificData.note;
        }
      }
      updateData.providerSpecificData = {
        ...(existing.providerSpecificData || {}),
        ...incomingProviderSpecificData,
      };
      if (isManualReenable) {
        delete updateData.providerSpecificData.autoDisabledAt;
        delete updateData.providerSpecificData.autoDisabledReason;
        delete updateData.providerSpecificData.autoDisabledCode;
        delete updateData.providerSpecificData.antigravityCapabilities;
      }
      if (
        Object.prototype.hasOwnProperty.call(providerSpecificData || {}, "note") &&
        !incomingProviderSpecificData.note
      ) {
        delete updateData.providerSpecificData.note;
      }
      if (isAwsCredential && incomingProviderSpecificData.sessionToken === null) {
        delete updateData.providerSpecificData.sessionToken;
      }

      if (proxyConfig.hasAnyProxyField) {
        updateData.providerSpecificData.connectionProxyEnabled = proxyConfig.connectionProxyEnabled;
        updateData.providerSpecificData.connectionProxyUrl = proxyConfig.connectionProxyUrl;
        updateData.providerSpecificData.connectionNoProxy = proxyConfig.connectionNoProxy;
      }

      if (proxyPoolResult.hasProxyPoolField) {
        if (proxyPoolResult.proxyPoolId === null) {
          delete updateData.providerSpecificData.proxyPoolId;
        } else {
          updateData.providerSpecificData.proxyPoolId = proxyPoolResult.proxyPoolId;
        }
      }
    }

    const updated = await updateProviderConnection(id, updateData);
    if (isManualReenable) {
      await unquarantineProvider({ connectionId: id }).catch(() => {});
    }

    return NextResponse.json({ connection: toProviderConnectionResponse(updated) });
  } catch (error) {
    console.log("Error updating connection:", error);
    return NextResponse.json({ error: "Failed to update connection" }, { status: 500 });
  }
}

// DELETE /api/providers/[id] - Delete connection
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;

    const deleted = await deleteProviderConnection(id);
    if (!deleted) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    return NextResponse.json({ message: "Connection deleted successfully" });
  } catch (error) {
    console.log("Error deleting connection:", error);
    return NextResponse.json({ error: "Failed to delete connection" }, { status: 500 });
  }
}

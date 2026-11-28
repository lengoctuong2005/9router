import { redactSecretText, redactSecretsInValue, sanitizeSensitiveHeaders } from "./secretRedactor.js";

const isNode = typeof process !== "undefined" && process.versions?.node && typeof window === "undefined";

function isLoggingEnabled() {
  return typeof process !== "undefined" && process.env?.ENABLE_REQUEST_LOGS === "true";
}

let fs = null;
let path = null;

function getLogsDir() {
  if (!path) return null;
  return path.join(typeof process !== "undefined" && process.cwd ? process.cwd() : ".", "logs");
}

async function ensureNodeModules() {
  if (!isNode || !isLoggingEnabled() || fs) return;
  try {
    fs = await import("fs");
    path = await import("path");
  } catch {
  }
}

// Format timestamp for folder name: 20251228_143045_123
function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const h = pad(date.getHours());
  const min = pad(date.getMinutes());
  const s = pad(date.getSeconds());
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${y}${m}${d}_${h}${min}${s}_${ms}`;
}

async function createLogSession(sourceFormat, targetFormat, model) {
  await ensureNodeModules();
  const logsDir = getLogsDir();
  if (!fs || !logsDir) return null;

  try {
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }

    const timestamp = formatTimestamp();
    const safeModel = (model || "unknown").replace(/[/:]/g, "-");
    const folderName = `${sourceFormat}_${targetFormat}_${safeModel}_${timestamp}`;
    const sessionPath = path.join(logsDir, folderName);

    fs.mkdirSync(sessionPath, { recursive: true });

    return sessionPath;
  } catch (err) {
    console.log("[LOG] Failed to create log session:", err.message);
    return null;
  }
}

// Write JSON file
function writeJsonFile(sessionPath, filename, data) {
  if (!fs || !sessionPath) return;
  
  try {
    const filePath = path.join(sessionPath, filename);
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
  } catch (err) {
    console.log(`[LOG] Failed to write ${filename}:`, err.message);
  }
}

function redactChunk(chunk) {
  if (chunk === null || chunk === undefined) return "";
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(chunk)) {
    return redactSecretText(chunk.toString("utf8"));
  }
  return redactSecretText(String(chunk));
}

function createNoOpLogger() {
  return {
    sessionPath: null,
    logClientRawRequest() {},
    logRawRequest() {},
    logOpenAIRequest() {},
    logTargetRequest() {},
    logProviderResponse() {},
    appendProviderChunk() {},
    appendOpenAIChunk() {},
    logConvertedResponse() {},
    appendConvertedChunk() {},
    logError() {}
  };
}

export async function createRequestLogger(sourceFormat, targetFormat, model) {
  if (!isLoggingEnabled()) {
    return createNoOpLogger();
  }

  const sessionPath = await createLogSession(sourceFormat, targetFormat, model);

  return {
    get sessionPath() { return sessionPath; },

    logClientRawRequest(endpoint, body, headers = {}) {
      writeJsonFile(sessionPath, "1_req_client.json", {
        timestamp: new Date().toISOString(),
        endpoint: typeof endpoint === "string" ? redactSecretText(endpoint) : endpoint,
        headers: sanitizeSensitiveHeaders(headers),
        body: redactSecretsInValue(body)
      });
    },

    logRawRequest(body, headers = {}) {
      writeJsonFile(sessionPath, "2_req_source.json", {
        timestamp: new Date().toISOString(),
        headers: sanitizeSensitiveHeaders(headers),
        body: redactSecretsInValue(body)
      });
    },

    logOpenAIRequest(body) {
      writeJsonFile(sessionPath, "3_req_openai.json", {
        timestamp: new Date().toISOString(),
        body: redactSecretsInValue(body)
      });
    },

    logTargetRequest(url, headers, body) {
      writeJsonFile(sessionPath, "4_req_target.json", {
        timestamp: new Date().toISOString(),
        url: typeof url === "string" ? redactSecretText(url) : url,
        headers: sanitizeSensitiveHeaders(headers),
        body: redactSecretsInValue(body)
      });
    },

    logProviderResponse(status, statusText, headers, body) {
      const filename = "5_res_provider.json";
      writeJsonFile(sessionPath, filename, {
        timestamp: new Date().toISOString(),
        status,
        statusText,
        headers: sanitizeSensitiveHeaders(headers),
        body: redactSecretsInValue(body)
      });
    },

    appendProviderChunk(chunk) {
      if (!fs || !sessionPath) return;
      try {
        const filePath = path.join(sessionPath, "5_res_provider.txt");
        fs.appendFileSync(filePath, redactChunk(chunk));
      } catch {
      }
    },

    appendOpenAIChunk(chunk) {
      if (!fs || !sessionPath) return;
      try {
        const filePath = path.join(sessionPath, "6_res_openai.txt");
        fs.appendFileSync(filePath, redactChunk(chunk));
      } catch {
      }
    },

    logConvertedResponse(body) {
      writeJsonFile(sessionPath, "7_res_client.json", {
        timestamp: new Date().toISOString(),
        body: redactSecretsInValue(body)
      });
    },

    appendConvertedChunk(chunk) {
      if (!fs || !sessionPath) return;
      try {
        const filePath = path.join(sessionPath, "7_res_client.txt");
        fs.appendFileSync(filePath, redactChunk(chunk));
      } catch {
      }
    },

    logError(error, requestBody = null) {
      writeJsonFile(sessionPath, "6_error.json", {
        timestamp: new Date().toISOString(),
        error: redactSecretText(error?.message || String(error)),
        stack: error?.stack ? redactSecretText(error.stack) : undefined,
        requestBody: redactSecretsInValue(requestBody)
      });
    }
  };
}

export function logRequest() {}
export function logResponse() {}
export function logError(provider, { error, url, model, requestBody }) {
  const logsDir = getLogsDir();
  if (!fs || !logsDir) return;

  try {
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }

    const date = new Date().toISOString().split("T")[0];
    const logPath = path.join(logsDir, `${provider}-${date}.log`);

    const logEntry = {
      timestamp: new Date().toISOString(),
      type: "error",
      provider,
      model,
      url: typeof url === "string" ? redactSecretText(url) : url,
      error: redactSecretText(error?.message || String(error)),
      stack: error?.stack ? redactSecretText(error.stack) : undefined,
      requestBody: redactSecretsInValue(requestBody)
    };

    fs.appendFileSync(logPath, JSON.stringify(logEntry) + "\n");
  } catch (err) {
    console.log("[LOG] Failed to write error log:", err.message);
  }
}

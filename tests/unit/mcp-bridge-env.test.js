import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import Module, { createRequire } from "node:module";
import path from "node:path";

let testApi;
try {
  testApi = await import("vitest");
} catch (error) {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  testApi = await import("node:test");
}

const describe = testApi.describe;
const it = testApi.it ?? testApi.test;

const srcRoot = path.resolve(import.meta.dirname, "../../src");
const origResolveFilename = Module._resolveFilename;
Module._resolveFilename = function resolveWithAlias(request, parent, isMain, options) {
  if (typeof request === "string" && request.startsWith("@/")) {
    return origResolveFilename.call(this, path.join(srcRoot, request.slice(2)), parent, isMain, options);
  }
  return origResolveFilename.call(this, request, parent, isMain, options);
};

const require = createRequire(import.meta.url);
const { buildSafeMcpEnv } = require("../../src/lib/mcp/stdioSseBridge.js");

const fixtureVal = (name) => `fixture-${name}`;

describe("buildSafeMcpEnv", () => {
  it("keeps allowlisted keys and strips secrets and unapproved env vars", () => {
    const baseEnv = {
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/tester",
      USER: "tester",
      LOGNAME: "tester",
      SHELL: "/bin/bash",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      LC_CTYPE: "UTF-8",
      TERM: "xterm-256color",
      TMPDIR: "/tmp",
      TZ: "UTC",
      NODE_ENV: "production",
      NODE_OPTIONS: "--max-old-space-size=512",
      XDG_CONFIG_HOME: "/home/tester/.config",
      XDG_DATA_HOME: "/home/tester/.local/share",
      XDG_CACHE_HOME: "/home/tester/.cache",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "wayland-0",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      NVM_DIR: "/home/tester/.nvm",
      NVM_BIN: "/home/tester/.nvm/versions/node/v24/bin",
      PYTHONPATH: "/opt/py",
      VIRTUAL_ENV: "/opt/venv",
      JWT_SECRET: fixtureVal("jwt"),
      API_KEY_SECRET: fixtureVal("api-key-secret"),
      INITIAL_PASSWORD: fixtureVal("init-pw"),
      MACHINE_ID_SALT: fixtureVal("salt"),
      CONTEXTFORGE_TOKEN: fixtureVal("cf"),
      CUSTOM_SECRET: fixtureVal("custom"),
      MY_API_KEY: fixtureVal("my-key"),
      DB_PASSWORD: fixtureVal("db"),
      GITHUB_TOKEN: fixtureVal("gh"),
      UNRELATED_VAR: "should-not-pass",
    };

    const safe = buildSafeMcpEnv(baseEnv);

    assert.equal(safe.PATH, baseEnv.PATH);
    assert.equal(safe.HOME, baseEnv.HOME);
    assert.equal(safe.LC_CTYPE, baseEnv.LC_CTYPE);
    assert.equal(safe.NVM_DIR, baseEnv.NVM_DIR);
    assert.equal(safe.VIRTUAL_ENV, baseEnv.VIRTUAL_ENV);

    for (const secretKey of [
      "JWT_SECRET",
      "API_KEY_SECRET",
      "INITIAL_PASSWORD",
      "MACHINE_ID_SALT",
      "CONTEXTFORGE_TOKEN",
      "CUSTOM_SECRET",
      "MY_API_KEY",
      "DB_PASSWORD",
      "GITHUB_TOKEN",
      "UNRELATED_VAR",
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(safe, secretKey), false);
    }
  });

  it("allows plugin.allowedEnv from baseEnv and plugin.env literals", () => {
    const baseEnv = {
      PATH: "/usr/bin",
      HOME: "/home/tester",
      GITHUB_TOKEN: fixtureVal("allowed"),
      JWT_SECRET: fixtureVal("never-allowed"),
    };

    const safe = buildSafeMcpEnv(baseEnv, ["GITHUB_TOKEN"], {
      MCP_MODE: "stdio",
      CUSTOM_PORT: 9090,
    });

    assert.equal(safe.PATH, "/usr/bin");
    assert.equal(safe.HOME, "/home/tester");
    assert.equal(safe.GITHUB_TOKEN, fixtureVal("allowed"));
    assert.equal(safe.MCP_MODE, "stdio");
    assert.equal(safe.CUSTOM_PORT, "9090");
    assert.equal(Object.prototype.hasOwnProperty.call(safe, "JWT_SECRET"), false);
  });

  it("passes PATH/HOME and strips secrets when spawning a real child process", async () => {
    const safeEnv = buildSafeMcpEnv(
      {
        ...process.env,
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: process.env.HOME || "/tmp",
        JWT_SECRET: fixtureVal("jwt-child"),
        CONTEXTFORGE_TOKEN: fixtureVal("cf-child"),
      },
      [],
      { PLUGIN_LITERAL: "ok" }
    );

    const output = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "-e",
          "process.stdout.write(JSON.stringify({ path: Boolean(process.env.PATH), home: Boolean(process.env.HOME), jwt: process.env.JWT_SECRET ?? null, cf: process.env.CONTEXTFORGE_TOKEN ?? null, literal: process.env.PLUGIN_LITERAL ?? null }))",
        ],
        { stdio: ["ignore", "pipe", "pipe"], env: safeEnv }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`child exited ${code}: ${stderr}`));
        else resolve(JSON.parse(stdout));
      });
    });

    assert.deepEqual(output, {
      path: true,
      home: true,
      jwt: null,
      cf: null,
      literal: "ok",
    });
  });
});

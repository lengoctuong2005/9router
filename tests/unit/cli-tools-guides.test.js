import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_TOOLS } from "../../src/shared/constants/cliTools.js";

const PUBLIC_DIR = path.resolve(import.meta.dirname, "../../public");

describe("CLI_TOOLS guide entries", () => {
  for (const id of ["aider", "gemini", "zed", "windsurf", "goose"]) {
    it(`defines valid guide metadata and existing icon for ${id}`, () => {
      const tool = CLI_TOOLS[id];
      expect(tool).toBeDefined();
      expect(tool.id).toBe(id);
      expect(tool.configType).toBe("guide");
      expect(Array.isArray(tool.guideSteps)).toBe(true);
      expect(tool.guideSteps.length).toBeGreaterThanOrEqual(3);
      expect(fs.existsSync(path.join(PUBLIC_DIR, tool.image.replace(/^\//, "")))).toBe(true);
    });
  }
});

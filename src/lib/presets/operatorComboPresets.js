export const OPERATOR_COMBO_PRESETS = [
  {
    id: "gemini-neon-fable-team",
    name: "Gemini 4 Neon + Fable 5.2 Team",
    category: "multi-agent-team",
    strategy: "fusion-agentic",
    gearboxLevel: "L3",
    controlMode: "autonomous",
    models: ["cc/claude-fable-5", "gc/gemini-4-neon", "cc/claude-sonnet-5"],
    promptId: "gemini-neon-fable-ai-team",
    description: "Fable 5.2 plans and reviews while Gemini 4 Neon executes parallel implementation slices.",
  },
  {
    id: "gpt61-jev-quant",
    name: "GPT-6.1 + JEV Quant Calibration",
    category: "quant-architecture",
    strategy: "smart",
    gearboxLevel: "L2",
    controlMode: "supervised",
    models: ["oc/gpt-6.1", "oc/jev-1.13-free", "cc/claude-opus-5"],
    promptId: "gpt61-jev-trading-bot",
    description: "High-reasoning research layer paired with calibrated JEV scoring and deterministic risk gates.",
  },
  {
    id: "local-uncensored-offline",
    name: "Local Uncensored Offline Stack",
    category: "local-offline-ai",
    strategy: "fallback",
    gearboxLevel: "L1",
    controlMode: "offline-strict",
    models: [
      "ollama/gemma-4-31b-it-heretic",
      "ollama/qwen3.5-queen-27b",
      "ollama/assistant-pepe-70b",
    ],
    promptId: "local-uncensored-ai-offline",
    description: "Air-gapped local GGUF inference chain with hardware-budget fallback and zero remote telemetry.",
  },
  {
    id: "operator-universal",
    name: "Universal Operator",
    category: "operator-persona",
    strategy: "smart",
    gearboxLevel: "L2",
    controlMode: "interactive",
    models: ["cc/claude-opus-5", "cc/claude-sonnet-5", "cc/claude-haiku-4-5-20251001"],
    promptId: "the-operator-universal",
    description: "Direct build, rebuild, fix, and research operator routing across tiered Claude models.",
  },
  {
    id: "codila-gemini-4-neon",
    name: "Codila Gemini 4 Neon Skills",
    category: "gemini-4-neon",
    strategy: "fusion-agentic",
    gearboxLevel: "L2",
    controlMode: "autonomous",
    models: ["gc/gemini-4-neon", "cc/claude-sonnet-5", "oc/jev-1.13-free"],
    promptId: "gemini4-neon-everything",
    description: "Skill-curated Gemini 4 Neon execution profile backed by 0xcodila.com skill recipes.",
  },
];

export function listOperatorPresets({ category } = {}) {
  if (!category) return [...OPERATOR_COMBO_PRESETS];
  return OPERATOR_COMBO_PRESETS.filter((preset) => preset.category === category);
}

export function getOperatorPreset(id) {
  if (typeof id !== "string" || !id.trim()) return null;
  return OPERATOR_COMBO_PRESETS.find((preset) => preset.id === id.trim()) || null;
}

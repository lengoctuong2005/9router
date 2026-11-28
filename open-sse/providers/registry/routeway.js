export default {
  id: "routeway",
  priority: 52,
  hasFree: true,
  alias: "rw",
  aliases: ["routeway-ai"],
  uiAlias: "rw",
  display: {
    name: "Routeway",
    icon: "alt_route",
    color: "#6366F1",
    textIcon: "RW",
    website: "https://routeway.ai",
    notice: {
      apiKeyUrl: "https://routeway.ai",
    },
  },
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  serviceKinds: ["llm"],
  passthroughModels: true,
  transport: {
    baseUrl: "https://api.routeway.ai/v1/chat/completions",
    validateUrl: "https://api.routeway.ai/v1/models",
    modelsUrl: "https://api.routeway.ai/v1/models",
    headers: {
      "User-Agent": "Mozilla/5.0 9Router/0.5.119",
    },
  },
  models: [
    { id: "minimax-m3.1-flash:free", name: "MiniMax M3.1 Flash (Free)" },
    { id: "muse-glimmer-30b:free", name: "Muse Glimmer 30B (Free)" },
    { id: "gemma-4-26b-a4b-it-luminous:free", name: "Gemma 4 26B Luminous (Free)" },
    { id: "llama-3.3-70b-instruct:free", name: "Llama 3.3 70B Instruct (Free)" },
    { id: "step-3.7-flash:free", name: "Step 3.7 Flash (Free)" },
  ],
};

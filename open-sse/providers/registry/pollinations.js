export default {
  id: "pollinations",
  priority: 45,
  hasFree: true,
  alias: "pol",
  aliases: ["pollinations-ai"],
  uiAlias: "pol",
  display: {
    name: "Pollinations",
    icon: "eco",
    color: "#22C55E",
    textIcon: "PL",
    website: "https://pollinations.ai",
    notice: {
      apiKeyUrl: "https://enter.pollinations.ai",
    },
  },
  category: "free",
  authType: "none",
  noAuth: true,
  authModes: ["none", "apikey"],
  serviceKinds: ["llm"],
  passthroughModels: true,
  transport: {
    baseUrl: "https://text.pollinations.ai/openai",
    validateUrl: "https://text.pollinations.ai/models",
    modelsUrl: "https://text.pollinations.ai/models",
    noAuth: true,
  },
  models: [
    { id: "openai-fast", name: "OpenAI Fast (Pollinations Free)" },
    { id: "openai", name: "OpenAI Fast Alias (Pollinations Free)" },
  ],
};

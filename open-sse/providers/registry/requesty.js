export default {
  id: "requesty",
  priority: 66,
  hasFree: true,
  alias: "requesty",
  aliases: ["rq"],
  uiAlias: "requesty",
  display: {
    name: "Requesty",
    icon: "router",
    color: "#8B5CF6",
    textIcon: "RQ",
    website: "https://requesty.ai",
    notice: {
      apiKeyUrl: "https://app.requesty.ai/api-keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  serviceKinds: ["llm"],
  passthroughModels: true,
  transport: {
    baseUrl: "https://router.requesty.ai/v1/chat/completions",
    validateUrl: "https://router.requesty.ai/v1/models",
    modelsUrl: "https://router.requesty.ai/v1/models",
  },
  models: [
    { id: "openai/gpt-4o-mini", name: "GPT-4o Mini (Requesty)" },
    { id: "vertex/gemini-4-neon", name: "Gemini 4 Neon (Requesty)" },
  ],
};

export default {
  id: "deepinfra",
  priority: 65,
  hasFree: true,
  alias: "deepinfra",
  aliases: ["di"],
  uiAlias: "deepinfra",
  display: {
    name: "DeepInfra",
    icon: "memory",
    color: "#3B82F6",
    textIcon: "DI",
    website: "https://deepinfra.com",
    notice: {
      apiKeyUrl: "https://deepinfra.com/dash/api_keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  serviceKinds: ["llm"],
  passthroughModels: true,
  transport: {
    baseUrl: "https://api.deepinfra.com/v1/openai/chat/completions",
    validateUrl: "https://api.deepinfra.com/v1/openai/models",
    modelsUrl: "https://api.deepinfra.com/v1/openai/models",
  },
  models: [
    { id: "deepseek-ai/DeepSeek-R1", name: "DeepSeek R1 (DeepInfra)" },
    { id: "meta-llama/Llama-3.3-70B-Instruct", name: "Llama 3.3 70B (DeepInfra)" },
    { id: "Qwen/Qwen3-235B-A22B", name: "Qwen3 235B (DeepInfra)" },
  ],
};

export default {
  id: "novita",
  priority: 64,
  hasFree: true,
  alias: "novita",
  aliases: ["novita-ai"],
  uiAlias: "novita",
  display: {
    name: "Novita AI",
    icon: "bolt",
    color: "#10B981",
    textIcon: "NV",
    website: "https://novita.ai",
    notice: {
      apiKeyUrl: "https://novita.ai/settings/key-management",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  serviceKinds: ["llm"],
  passthroughModels: true,
  transport: {
    baseUrl: "https://api.novita.ai/openai/v1/chat/completions",
    validateUrl: "https://api.novita.ai/openai/v1/models",
    modelsUrl: "https://api.novita.ai/openai/v1/models",
  },
  models: [
    { id: "deepseek/deepseek-v3.2", name: "DeepSeek V3.2 (Novita)" },
    { id: "meta-llama/llama-3.3-70b-instruct", name: "Llama 3.3 70B (Novita)" },
    { id: "qwen/qwen3-coder-480b-a35b-instruct", name: "Qwen3 Coder 480B (Novita)" },
    { id: "openai/gpt-oss-120b", name: "GPT-OSS 120B (Novita)" },
  ],
};

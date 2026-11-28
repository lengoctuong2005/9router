export default {
  id: "modelscope",
  priority: 53,
  hasFree: true,
  alias: "ms",
  aliases: ["modelscope-cn"],
  uiAlias: "ms",
  display: {
    name: "ModelScope",
    icon: "hub",
    color: "#624AFF",
    textIcon: "MS",
    website: "https://modelscope.cn",
    notice: {
      apiKeyUrl: "https://modelscope.cn/my/myaccesstoken",
    },
  },
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  serviceKinds: ["llm"],
  passthroughModels: true,
  transport: {
    baseUrl: "https://api-inference.modelscope.cn/v1/chat/completions",
    validateUrl: "https://api-inference.modelscope.cn/v1/models",
    modelsUrl: "https://api-inference.modelscope.cn/v1/models",
  },
  models: [
    { id: "deepseek-ai/DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash (ModelScope)" },
    { id: "deepseek-ai/DeepSeek-V4-Pro", name: "DeepSeek V4 Pro (ModelScope)" },
    { id: "deepseek-ai/DeepSeek-V4-Flash-0731", name: "DeepSeek V4 Flash (ModelScope)" },
  ],
};

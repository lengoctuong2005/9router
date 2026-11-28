import antigravity from "./antigravity.js";

const agyCli = {
  id: "agy-cli",
  alias: "agy-cli",
  display: {
    name: "Antigravity CLI (Local ACP)",
    icon: "terminal",
    color: "#F59E0B",
    textIcon: "AGY",
    website: "https://antigravity.google/docs/getting-started?tab=cli",
  },
  category: "free",
  authType: "none",
  noAuth: true,
  authModes: ["none"],
  authHint: "Uses the locally authenticated agy CLI. Requires AGY_CLI_ENABLED=1 on a trusted local server. Text-only; client tools are rejected.",
  serviceKinds: ["llm"],
  transport: {
    baseUrl: "agy://acp/stdio",
    format: "openai",
    noAuth: true,
  },
  models: antigravity.models
    .filter(({ id }) => /^(?:gemini-(?:4-(?:hydrogen|neon|argon)|3\.8-flash)|claude-(?:opus|sonnet)-5-5)-(?:low|medium|high|xhigh)$|^gpt-oss-120b-medium$/.test(id))
    .map(({ id, name }) => ({ id, name })),
};

export default agyCli;

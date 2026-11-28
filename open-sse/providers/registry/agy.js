import antigravity from "./antigravity.js";
import { ANTIGRAVITY_CLI_USER_AGENT } from "../shared.js";

const agy = {
  id: "agy",
  priority: 21,
  alias: "agy",
  uiAlias: "agy",
  display: {
    name: "Antigravity CLI (OAuth)",
    icon: "terminal",
    color: "#F59E0B",
    textIcon: "AGY",
    website: "https://antigravity.google",
    notice: {
      signupUrl: "https://antigravity.google",
    },
  },
  category: "oauth",
  hasOAuth: true,
  authModes: ["oauth"],
  serviceKinds: [...antigravity.serviceKinds],
  transport: {
    ...antigravity.transport,
    headers: {
      ...antigravity.transport.headers,
      "User-Agent": ANTIGRAVITY_CLI_USER_AGENT,
    },
    retry: { ...antigravity.transport.retry },
    usage: { ...antigravity.transport.usage },
  },
  models: [...antigravity.models],
  oauth: {
    ...antigravity.oauth,
    loadCodeAssistUserAgent: ANTIGRAVITY_CLI_USER_AGENT,
    scopes: [...antigravity.oauth.scopes],
  },
  searchViaChat: { ...antigravity.searchViaChat },
  features: { ...antigravity.features },
};

export default agy;

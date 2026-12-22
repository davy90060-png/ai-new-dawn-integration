import { Plugin } from "@opencode/plugin";
import { setupOpenCode } from "./adapter.mjs";

export default Plugin.define({ id: "ai-new-dawn", setup: setupOpenCode });

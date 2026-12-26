import { startBridge } from "../lib/bridge.mjs";
import { Agent } from "../lib/server.mjs";

export default {
  name: "fake",
  defaultModel: "none",
  available: async () => ({ ok: true }),
  async run({ task, site, agent, tools, policy, instructions, report }) {
    report({ turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });
    const bridge = await startBridge({ agent, tools, policy, instructions });
    try {
      const token = bridge.mcpServer().env.TURNO_EVAL_BRIDGE_TOKEN;
      const client = {
        async callTool(request) {
          const res = await fetch(`${bridge.url}/call`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(request),
          });
          if (!res.ok) throw new Error(`Bridge returned HTTP ${res.status}`);
          return res.json();
        },
      };
      const ctx = { agent: new Agent(client), site };
      await task.run(ctx);
      return ctx.answer;
    } finally {
      await bridge.close();
    }
  },
};

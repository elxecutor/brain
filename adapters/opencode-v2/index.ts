import { Plugin } from "@opencode/plugin";
import { recall } from "../recall.js";

export default Plugin.define({
  id: "brain-recall",
  async setup(ctx) {
    await ctx.session.hook("context", async event => {
      const last = event.messages.findLast(message => message.role === "user");
      if (!last) return;
      const query = last.content.map(part => part.type === "text" ? part.text : "").join(" ").trim();
      if (!query) return;
      const memory = await recall(query).catch(() => "");
      if (memory) event.system.push({ type: "text", text: memory });
    });
  },
});

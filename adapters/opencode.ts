import { recall } from "./recall.js";

type Input = { sessionID?: string };
type Part = { type: string; text?: string; synthetic?: boolean };

export default async function brainRecall() {
  const pending = new Map<string, Promise<string>>();
  return {
    "chat.message": async (input: Input, output: { parts: Part[] }) => {
      if (!input.sessionID) return;
      const prompt = output.parts.filter(p => p.type === "text" && !p.synthetic).map(p => p.text).join(" ");
      pending.delete(input.sessionID);
      if (pending.size >= 64) pending.delete(pending.keys().next().value!);
      pending.set(input.sessionID, recall(prompt).catch(() => ""));
    },
    "experimental.chat.system.transform": async (input: Input, output: { system: string[] }) => {
      if (!input.sessionID) return;
      const task = pending.get(input.sessionID);
      if (!task) return;
      const context = await Promise.race([task, Bun.sleep(1500).then(() => "")]);
      if (pending.get(input.sessionID) !== task) return;
      pending.delete(input.sessionID);
      if (context) output.system.push(context);
    },
  };
}

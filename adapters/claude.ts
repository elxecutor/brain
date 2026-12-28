import { recall } from "./recall.js";

try {
  const event = JSON.parse(await Bun.stdin.text());
  if (event.hook_event_name === "UserPromptSubmit" && typeof event.prompt === "string") {
    const additionalContext = await recall(event.prompt);
    if (additionalContext) {
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } }));
    }
  }
} catch {
  console.error("Brain recall unavailable; continuing without memory.");
}

import "dotenv/config";
import Anthropic from "@anthropic-ai/sdk";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Save the screenshot to assistant/data/test-schedule.jpg and run this
const imagePath = join(__dirname, "../../data/test-schedule.png");
const base64 = readFileSync(imagePath).toString("base64");

const anthropic = new Anthropic();

const response = await anthropic.messages.create({
  model: "claude-sonnet-4-5",
  max_tokens: 1024,
  messages: [
    {
      role: "user",
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: base64 },
        },
        {
          type: "text",
          text: "Describe everything you see in this image in detail, then list every date and time you can read.",
        },
      ],
    },
  ],
});

console.log(response.content[0]);

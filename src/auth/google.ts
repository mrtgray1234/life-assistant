import { google } from "googleapis";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import http from "http";
import { URL } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOKEN_PATH = join(__dirname, "../../data/google-token.json");

function loadToken(): Record<string, unknown> | null {
  // 1. Try file (local dev)
  if (existsSync(TOKEN_PATH)) {
    return JSON.parse(readFileSync(TOKEN_PATH, "utf-8"));
  }
  // 2. Try env var (Railway / production)
  if (process.env.GOOGLE_TOKEN_BASE64) {
    return JSON.parse(Buffer.from(process.env.GOOGLE_TOKEN_BASE64, "base64").toString("utf-8"));
  }
  return null;
}

export function getOAuth2Client() {
  const client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID!,
    process.env.GOOGLE_CLIENT_SECRET!,
    process.env.GOOGLE_REDIRECT_URI ?? "http://localhost:3001/oauth2callback",
  );

  const token = loadToken();
  if (token) {
    client.setCredentials(token);

    // Auto-save refreshed tokens to file if possible
    client.on("tokens", (tokens) => {
      try {
        const existing = existsSync(TOKEN_PATH)
          ? JSON.parse(readFileSync(TOKEN_PATH, "utf-8"))
          : {};
        writeFileSync(TOKEN_PATH, JSON.stringify({ ...existing, ...tokens }, null, 2));
      } catch {
        // On Railway filesystem is ephemeral — that's fine, refresh token persists
      }
    });
  }

  return client;
}

export function isAuthenticated(): boolean {
  return loadToken() !== null;
}

/**
 * Run a local OAuth flow. Opens the auth URL and listens on PORT for the callback.
 * Call this once during setup: `npx tsx src/auth/google.ts`
 */
export async function runOAuthFlow(): Promise<void> {
  const port = parseInt(process.env.PORT ?? "3001", 10);
  const client = getOAuth2Client();

  const authUrl = client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [
      "https://www.googleapis.com/auth/calendar",
      "https://www.googleapis.com/auth/gmail.readonly",
    ],
  });

  console.log("\n=== Google OAuth Setup ===");
  console.log("Open this URL in your browser:\n");
  console.log(authUrl);
  console.log("\nWaiting for redirect...\n");

  await new Promise<void>((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url!, `http://localhost:${port}`);
        const code = url.searchParams.get("code");
        const error = url.searchParams.get("error");

        if (error) {
          res.end(`Google returned an error: ${error}`);
          server.close();
          reject(new Error(`OAuth error: ${error}`));
          return;
        }

        if (!code) {
          res.end(`No code received.`);
          return;
        }

        const { tokens } = await client.getToken(code);
        writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));

        res.end("Authentication successful! You can close this tab.");
        console.log("✓ Google credentials saved to data/google-token.json");
        server.close();
        resolve();
      } catch (err) {
        res.end("Authentication failed.");
        reject(err);
      }
    });

    server.listen(port, () => console.log(`Listening on http://localhost:${port}`));
    server.on("error", reject);
  });
}

// Run directly: `npx tsx src/auth/google.ts`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  import("dotenv/config").then(() => runOAuthFlow()).catch(console.error);
}

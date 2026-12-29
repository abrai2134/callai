import { config } from "./config.ts";

export async function notify(text: string): Promise<void> {
  const { token, chat } = config.telegram;
  if (!token || !chat) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000) }), signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) console.error(`Telegram message failed (${res.status})`);
  } catch {
    // The error text can contain the request URL, which holds the token.
    console.error("Telegram message failed (network)");
  }
}

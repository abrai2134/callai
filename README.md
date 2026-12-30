# callai

An AI phone assistant that answers calls you miss, talks to the caller, puts the call through to you when it matters, and phones your team for you, now or on a schedule.

- **Answers for you.** Finds out who is calling and why, takes messages, and declines sales calls.
- **Transfers.** Your phone rings, you hear who it is and why, and press 1 to accept. If you don't, the assistant returns to the caller and takes a message. You choose: *Yes*, *Urgent only* or *No*.
- **Calls your team.** "Ask my whole team for today's status every weekday at 6 pm." You review the calls, then schedule them. It retries when nobody answers and calls back later when asked to.
- **Reports.** Summary, messages and transcript of every call on the dashboard, and optionally on Telegram.
- **English and Hindi**, switching during the call.

It always says that it is an AI, and refuses to share OTPs, bank details or your number, or to agree to anything for you.

## 1. Try it without a phone line

Needs Node.js 22.18 or later and access to Claude.

```bash
npm install
cp .env.example .env
```

In `.env` set `OWNER_NAME`, `DASHBOARD_PASSWORD` and `ANTHROPIC_API_KEY`. (To sign in through the browser instead of using a key, leave it empty and run `ant auth login`; ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart)

```bash
npm start
```

Open http://localhost:3000, sign in and use **Practice**. You type what the other person says.

## 2. Put it on a server

Plivo must reach it over https, all day, so use a small server and not your laptop. Choose a location in India (for example Mumbai) for shorter pauses. Run **one** copy only: the scheduler and the database are local to it.

```bash
docker build -t callai .
```

```bash
docker run -d --restart unless-stopped --env-file .env -p 127.0.0.1:3000:3000 -v callai-data:/app/data callai
```

Put an https proxy such as Caddy in front, and set `PUBLIC_URL` to the public address, for example `https://calls.example.com`. It must match exactly, because webhook signatures are computed from it. With `--env-file`, write values without quotes.

**Or on Render:** in the Render dashboard choose **New > Blueprint** and pick this repository. `render.yaml` sets up a paid always-on service in Singapore with a disk for the database, and asks for your keys. `PUBLIC_URL` is filled in from the service's address; set it only for a custom domain. Updates are deployed by hand, so that a push never cuts off a call.

## 3. Connect a phone number (Plivo)

1. Create a Plivo account in the **India data region** (it cannot be changed later), complete KYC, and rent an Indian number with voice.
2. In the Plivo console create an **XML application** with method POST for both:
   - Answer URL: `https://calls.example.com/plivo/inbound`
   - Hangup URL: `https://calls.example.com/plivo/hangup`
3. Assign the number to that application.
4. Fill `PLIVO_AUTH_ID`, `PLIVO_AUTH_TOKEN`, `PLIVO_NUMBER` and `OWNER_PHONE` in `.env`, and restart.
5. Call the Plivo number from another phone to test.

## 4. Send your missed calls to it

On most Indian GSM networks, dial these from your mobile. Replace the number with your Plivo number, and check with your operator, since codes and charges differ.

| Forward when | Turn on | Turn off |
|---|---|---|
| Not answered | `**61*+91XXXXXXXXXX#` | `##61#` |
| Busy or declined | `**67*+91XXXXXXXXXX#` | `##67#` |
| Unreachable | `**62*+91XXXXXXXXXX#` | `##62#` |

## Before you call people with it

India's telecom regulator (TRAI) amended its rules in September 2026 to cover calls placed by software and AI voices, including declaring them to the operator. Ask Plivo what applies to your number and use. Call only people who have agreed to it, such as your own team, and never use it for promotional calls. Transcripts are personal data: they stay in `DATA_DIR`, and their text is sent to Claude, and a summary to Telegram if you turn that on.

## Settings

All are in `.env.example`. Useful ones:

- `CALL_FROM_HOUR`, `CALL_UNTIL_HOUR`: when it may phone people (9 to 21).
- `MAX_ATTEMPTS`, `RETRY_MINUTES`: retries when nobody answers.
- `CLAUDE_MODEL`: `claude-opus-5-6` by default. If pauses on real calls feel long, try `claude-haiku-5-5`, which is smaller and cheaper, and compare the quality in Practice.
- `VOICE_EN`, `VOICE_HI`: Amazon Polly voices offered by Plivo.
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`: call summaries on Telegram.

## How it works

```
caller ─ Plivo ─ webhook ─ server.ts ─ calls.ts ─ assistant.ts ─ Claude
                              │           │
                          dashboard    SQLite ─ scheduler.ts ─ Plivo ─ your team
```

Plivo turns speech into text and reads replies aloud. With `SARVAM_API_KEY` set, [Sarvam](https://www.sarvam.ai) does the listening instead, which suits Hindi and mixed Hindi and English: Plivo streams the person's audio to this server, which passes it on to Sarvam. If Sarvam fails during a call, Plivo's recogniser takes over. The log says at start-up whether Sarvam accepted the key. The rules on when a transfer is allowed, when calls may be placed and how often they are retried are enforced in code, not left to the model.

```bash
npm test
```

## Known limits

- The assistant listens, thinks, then speaks, so there is a short pause before each reply. It says "Okay" while it thinks, and "One moment, please" if a reply takes several seconds.
- Outgoing calls open with "Hello, I am calling from OWNER_NAME. I have a message for NAME." and the message, without checking who answered. Neither direction mentions an AI in its opening. It says it is an AI if asked. Check your disclosure duties before calling people outside your team.
- After a transferred call ends, a caller who stays on the line is asked if they need anything else.

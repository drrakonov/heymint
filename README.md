# HeyMint

**Be in the meeting. Keep the conversation.**

HeyMint is a video conferencing platform with a built-in memory—combining live Stream-powered calls with speaker-aware AI summaries and grounded, source-cited meeting chat.

**[Live Demo](https://heymint.drakonov.lol)** · **[Architecture & Deployment Docs](./docs/ARCHITECTURE.md)**

<!-- ![HeyMint product demo](./docs/hero-demo.gif) -->

## Why HeyMint

Most calls leave behind scattered notes, unsearchable transcripts, or AI recaps that hallucinate details. HeyMint turns speaker-attributed transcripts into structured summaries and a searchable knowledge base, citing the exact speaker and timestamp behind every answer.

## Key Features

- **Instant & Protected Rooms** — Host free meetings for signed-in users or password-protected rooms, launched on demand or scheduled in advance.
- **Speaker-Aware Summaries** — Automatically generates structured overviews, key points, decisions, and action items after each call ends.
- **Grounded Q&A with Source Cards** — Ask follow-up questions powered by vector search and inspect expandable, timestamped speaker excerpts behind every claim.
- **Participant-Scoped Access & Auth** — Secures meeting insights to hosts and verified participants, backed by Google OAuth 2.0, Resend email OTP, and rotating JWT refresh cookies.

## How It Works

1. **Meet** — Hosts launch or schedule a room using GetStream video with individual audio capture and live transcription enabled.
2. **Process** — Stream webhooks enqueue durable jobs via PostgreSQL and Redis/BullMQ, where a background worker normalizes speaker-attributed segments.
3. **Index** — Segments are chunked with overlap, embedded into 768-dimensional vectors via Gemini (`pgvector`), and summarized with Groq.
4. **Ask** — Authorized participants review the recap and query the meeting through grounded chat backed by verified citation cards.

![HeyMint Architecture](./frontend/src/assets/images/arch.png)

## Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | React 19, TypeScript, Vite, Tailwind CSS, Zustand, Stream Video React SDK |
| **Backend** | Node.js, Express 5, TypeScript, Prisma ORM, PostgreSQL (`pgvector`), BullMQ & Redis |
| **Real-Time & Auth** | GetStream Video & Transcription, Passport (Google OAuth 2.0), Resend (OTP), JWT |
| **AI Pipeline** | Groq SDK (summarization & structured Q&A), Google Gemini (`gemini-embedding-001`), `js-tiktoken` |

## Quick Start

**Prerequisites:** Node.js, PostgreSQL (with the `pgvector` extension enabled), Redis, and API keys for GetStream, Groq, Google Gemini, Google OAuth, and Resend.

1. **Clone and configure the backend**

   ```bash
   git clone https://github.com/drrakonov/heymint.git
   cd heymint/backend
   cp .env.example .env
   ```

2. **Migrate, build, and start the API + worker**

   ```bash
   npm install
   npx prisma migrate deploy
   npm run build
   npm start        # Terminal 1: API server
   npm run worker   # Terminal 2: BullMQ transcription worker
   ```

3. **Start the frontend**

   ```bash
   cd ../frontend
   npm install
   echo "VITE_BACKEND_URL=http://localhost:5000" > .env
   npm run dev
   ```

For Stream webhook configuration, lifecycle rules, and Docker/Vercel production deployment, see [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

---

Built by [Abhay Pratap Singh](https://github.com/drrakonov)

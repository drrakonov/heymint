# HeyMint Architecture & Operations

Internal engineering reference for HeyMint's production deployment, real-time meeting lifecycle, BullMQ transcription pipeline, AI chat safeguards, and segment-aware RAG indexing. For the project overview and local quick start, see [README.md](../README.md).

![HeyMint Architecture](../frontend/src/assets/images/arch.png)

## Meeting insights pipeline

Meeting audio is captured with GetStream individual recording while Stream generates a speaker-attributed transcript. The verified Stream webhook (`POST /api/webhooks/stream`) records a durable PostgreSQL `TranscriptionJob` row and enqueues work in BullMQ over Redis (`transcription-jobs`), where a separate worker normalizes the transcript into `TranscriptSegment` rows, generates the structured `Summary`, and builds the `TranscriptChunk` vector index (`pgvector`).

Configure Stream to send video webhooks to `https://<backend-host>/api/webhooks/stream` and enable transcription for the `default` call type.

After configuring `backend/.env` from [backend/.env.example](../backend/.env.example):

```bash
cd backend
npx prisma migrate deploy
npm run build
```

Run the API and transcription worker as separate processes:

```bash
npm start
npm run worker
```

In production, [docker-compose.yml](../docker-compose.yml) runs `redis`, `backend`, `worker` (`node dist/workers/transcription.worker.js`), and `caddy` (configured via [Caddyfile](../Caddyfile) for `backend-heymint.drakonov.lol`).

## Session and meeting lifecycle deployment

Deploy the API and frontend together. Run `npx prisma migrate deploy` before starting the API so the lifecycle schema (`Meeting.startedAt`, `MeetingParticipant`, and `isComplete`/`isDeleted` states) and regenerated Prisma client (`npm run build`) are aligned across both the API and worker processes. Building does not mutate any live database.

- Set `BACKEND_URL` to the public HTTPS API origin and `CORS_ORIGIN` to the exact frontend origin (no path). Google's authorized callback uses `<BACKEND_URL>/api/auth/google/callback`. Successful OAuth redirects to `<CORS_ORIGIN>/auth/callback` with a short-lived, single-use authorization code bound to the browser's PKCE verifier, which is exchanged for an access token rather than placing tokens in redirect URLs.
- HTTPS deployments use host-only `Secure; SameSite=None` refresh cookies without a `Domain` attribute. Browser API requests target same-origin `/api`: Vite proxies to `VITE_BACKEND_URL` locally ([frontend/vite.config.ts](../frontend/vite.config.ts)), while Vercel proxies `/api/:path*` to `https://backend-heymint.drakonov.lol/api/:path*` ([frontend/vercel.json](../frontend/vercel.json)). If the production API origin moves, update `frontend/vercel.json`. Google OAuth redirects use `VITE_BACKEND_URL`.
- Set `TRUST_PROXY_HOPS` to the verified number of trusted reverse proxies (`1` behind Caddy or a single reverse proxy; `0` locally). Never enable blanket proxy trust.
- Subscribe the Stream video webhook to `call.session_started`, `call.session_ended`, `call.ended`, and the transcription started/ready/failed events. A meeting completes after Stream's session inactivity timeout once the last participant leaves; the host leaving while others remain does not end the call. Delayed events from older sessions do not stop capture in a newer session.
- Scheduled meetings that have never started expire 24 hours after their scheduled `startingTime`. Expiry is evaluated lazily on requests without a background scheduler; started meetings are exempt. Unstarted instant rooms appear in the host's Drafts tab and can be reopened or deleted; expired rooms appear in Past meetings without insight actions.

Validation before deploying:

```bash
# Frontend
cd frontend
npm run lint
npx tsc -p tsconfig.app.json --noEmit
npm run build

# Backend
cd ../backend
npm run build
```

After deployment, verify access-token refresh, Google OAuth login, a two-person call (including the host leaving first), explicit call ending, and summary generation via `[MeetingTrace]` logs.

## Refreshing during a meeting

A browser reload in the same tab can resume a joined meeting for up to two minutes, restoring microphone/camera selections and mute states. Ordinary navigation or explicitly leaving requires joining again. Resuming a protected room is validated against saved `MeetingParticipant` records on the backend, and device permission failures return the user to device setup. Host room setup gives Stream a 120-second inactivity window; **End call for everyone** still closes the session immediately.

Capture start requests are coalesced, active capture is preserved across rejoins, and transcription failures do not stop healthy audio recording. Delayed failure webhooks cannot overwrite an already-ready transcript job. A valid transcript with no speech completes without LLM calls or retries and displays `"No speech detected"`, while malformed transcripts remain errors. Silent rejoin sessions preserve existing summaries. Diagnostic tracing remains enabled (`[MeetingTrace]`, including `worker.no_speech`).

## Meeting chat safeguards

Meeting chat enforces participant/host access before retrieval or AI calls. Questions must be 1–2,000 characters, and each authenticated user is limited to 15 questions per 5 minutes across meetings on a single API instance (`express-rate-limit` in memory; swap to a shared store before horizontal scaling). Requests pass only that meeting's summary (if within budget) and up to 5 retrieved excerpts to Groq; no cross-room history is shared or persisted.

The model must return a strict JSON schema (`status`, `answer`, `sourceIds`), followed by server-side Zod validation of answer length (up to 6,000 characters), status enum (`answered`, `insufficient_context`, `refused`), and cited source IDs. Invalid, truncated, or policy-leaking output is rejected, and logs record only trace stages, IDs, and counts. Obvious prompt-extraction patterns are screened prior to model calls. Retrieved transcript text and speaker names are treated as untrusted data.

Source cards are built strictly from authorized PostgreSQL records rather than model-generated names or timestamps. Chunks store source segment IDs, session IDs, speakers, and meeting-relative timestamps in `TranscriptChunk.segments`. Retrieval returns these directly alongside the `pgvector` cosine similarity match without follow-up segment queries. Overlapping segments are deduplicated, context-budget trimming removes only whole segments, and relative timestamps are anchored to the earliest transcribed speech across the meeting's sessions.

On the client, chat answers render Markdown with raw HTML, images, and generated links disabled; source cards expand as plain escaped text.

## Segment-aware embedding index

Chunking reads normalized `TranscriptSegment` rows directly, grouping whole speech segments around a 500-token target with up to two overlapping segments capped at 120 estimated tokens. Token estimates use the bundled `js-tiktoken` (`cl100k_base`) tokenizer locally without network calls. A conservative 1,900-byte UTF-8 ceiling closes chunks early to stay within Gemini's embedding input limits. Oversized single segments are split at sentence or word boundaries (falling back to Unicode code points), preserving the original `segmentId` and speech interval without inventing word-level timings.

Embeddings are generated with Google's `gemini-embedding-001` (`768` dimensions), using paired `RETRIEVAL_DOCUMENT` and `RETRIEVAL_QUERY` task types over speaker-attributed text (`speaker: text`) without formatting timestamps.

During chat retrieval, the total source context budget is 6,000 estimated tokens including serialized citation metadata; summaries exceeding 1,800 estimated tokens are omitted whole to preserve room for transcript excerpts. When indexing completes, each meeting's `TranscriptChunk` index is replaced atomically inside a PostgreSQL transaction under a `Meeting` row lock (`FOR UPDATE`); if the underlying transcript snapshot changes mid-indexing, the indexer retries against the latest snapshot rather than overwriting newer segments. Legacy chunks without structured segment metadata are ignored by retrieval until re-indexed.

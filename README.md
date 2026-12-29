# DeutschMate — German A1–B2 learning MVP

The existing frontend is served unchanged by an Express app and now reads course content and learner progress from PostgreSQL via Prisma. The app is same-origin (`http://localhost:3000`) so the HttpOnly session cookie is used by the frontend API calls.

## Requirements

- Node.js 20+
- PostgreSQL 14+

## Run locally

```bash
npm install
cp .env.example .env
# Edit DATABASE_URL in .env for your local PostgreSQL user/database.
npx prisma migrate deploy
npm run db:seed
npm run dev
```

Open `http://localhost:3000`. Create an account with **Sign in** in the sidebar. Passwords are hashed with bcrypt; sessions use opaque, random tokens stored hashed in PostgreSQL and delivered in an HttpOnly, SameSite=Lax cookie. The app does not store microphone recordings; browser speech recognition sends only the transcript after the learner speaks.

For a development database, create a PostgreSQL database/user first, for example:

```sql
CREATE USER deutschmate WITH PASSWORD 'change-me';
CREATE DATABASE deutschmate OWNER deutschmate;
```

## Seeded content and API

The seed command imports curated A1–B2 lessons and vocabulary from `content-data.js`; it is idempotent. It creates 41 structured lessons (12 A1, 12 A2, 8 B1, 9 B2), 126 vocabulary entries (including alphabet, grammar words, everyday topics, and example sentences), and 32 original, unofficial reading/listening/writing/speaking and grammar practice tasks. The practice studio includes level-specific correction quizzes and interactive jumbled-sentence builders; learners get the correct form and a short explanation of the grammar rule. Lesson content is publicly readable; quiz answers are only evaluated and returned by the server after submission. The course path, practice, exam preparation, dashboard progression, and tutor support all four CEFR levels. B1/B2 grammar lessons cover subordinate and relative clauses, adjective endings, passive voice, and Konjunktiv II; grammar correction exercises are available from A1 through B2.

Main routes include `/api/auth/*` (including secure password reset), `/api/courses`, `/api/lessons`, `/api/vocabulary`, `/api/practice/exercises`, `/api/speaking/transcription`, `/api/tutor/chat`, and `/api/progress/dashboard`. `GET /api/health` checks the PostgreSQL connection.

Password-reset links are one-time tokens that expire after one hour; only their hashes are stored, and resetting a password revokes existing sessions. For local development without a mail provider, the reset link is printed in the server log. For production, configure `APP_BASE_URL`, `RESEND_API_KEY`, and a verified `PASSWORD_RESET_FROM` sender in Resend so reset links can be emailed.

## Optional AI tutor

The tutor uses a server-side OpenAI-compatible chat-completions endpoint. The example config targets OpenRouter (`https://openrouter.ai/api/v1`, model `openai/gpt-4o-mini`). Put your OpenRouter key in `LLM_API_KEY` in the ignored local `.env`; optionally change `LLM_BASE_URL`, `LLM_MODEL`, and `LLM_TIMEOUT_MS`. Without the API key, the endpoint returns an explicit `503` and the UI shows that the service is not configured; there are no canned AI replies. Provider usage may incur charges. Never put provider secrets in browser JavaScript or commit `.env`.

## Deploy to Vercel

The repository includes Vercel Node-function entry points under `api/` for the Express API. Vercel does not provide a PostgreSQL server automatically; first provision a hosted PostgreSQL database (for example Neon or Supabase).

1. Import this GitHub repository into Vercel and keep the project root as the root directory.
2. Configure these Vercel Project Environment Variables for Production: `DATABASE_URL` (the Supabase Transaction pooler URI), `DIRECT_URL` (the Supabase Session pooler URI), `APP_BASE_URL`, `RESEND_API_KEY`, `PASSWORD_RESET_FROM`, `LLM_API_KEY`, `LLM_BASE_URL=https://openrouter.ai/api/v1`, and `LLM_MODEL=openai/gpt-4o-mini`. Never commit `.env` or paste provider keys into frontend code.
3. On each Production deployment, `vercel-build` runs `prisma migrate deploy` using `DIRECT_URL`, then the idempotent seed script using `DATABASE_URL`. This avoids requiring a local machine to connect to the hosted database. Use the exact pooler URIs provided by the database provider; do not include placeholder text or surrounding quotes in Vercel values.
4. Deploy/redeploy and check `https://YOUR_DOMAIN/api/health`; it should report a connected database. Check `/api/courses` and `/api/practice/exercises` for seeded content, then register an account.

Use an HTTPS Vercel domain so production session cookies use the Secure flag. Serverless functions may scale to multiple instances; use the database provider's pooled runtime URL and sensible connection limits.

## Audio and speaking limitations

German speech synthesis and speech recognition run in the browser with `de-DE`; supported voices and recognition availability depend on the browser and installed system voices. Speech recognition is word matching only, not accent or pronunciation scoring. Microphone recordings are not uploaded or saved. A dedicated speech assessment provider would be required for phoneme/accent scoring and may be paid.

## Tests and migration notes

Run `npm test`. Apply schema migrations with `npm run db:migrate` in development or `npm run db:deploy`; seed with `npm run db:seed`. Vercel Production builds run migrations and seeding automatically using `DIRECT_URL` and `DATABASE_URL`. Set `NODE_ENV=production` behind HTTPS so session cookies use the Secure flag. Use a strong database password and keep `.env` out of version control.

This is a backend-integrated MVP with an expanding A1–B2 curriculum, not yet the originally requested 2,000-word complete curriculum. It does not currently provide Telugu lesson translations or full official exam coverage. Goethe-style activities are original, unofficial practice, not Goethe exam questions. Progress, bookmarks, quiz attempts, vocabulary reviews, sessions and speaking transcripts are per-user records in PostgreSQL.

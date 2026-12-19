# CallTrack API

Node/Express backend for call tracking and conversation intelligence (Twilio, Deepgram, Claude, Supabase).

## Setup

1. `npm install`
2. Copy `.env.example` to `.env` and fill it in.
3. Create the database: `npm run migrate` (needs `DATABASE_URL`), or paste `src/db/schema.sql` into the Supabase SQL editor. The schema can be run more than once.
4. `npm start`, then `curl http://localhost:3000/health`.

## Twilio number configuration

| Twilio console field | URL |
|---|---|
| A call comes in (POST) | `{BASE_URL}/webhooks/voice/incoming` |
| Call status changes (POST) | `{BASE_URL}/webhooks/voice/call-status` |

`BASE_URL` must be exactly the public URL Twilio calls (your Railway URL), because webhook signatures are checked against it.
To test locally with curl, set `TWILIO_VALIDATE_SIGNATURE=false`. Never do this in production.

## Dashboard API

Every `/api/*` route needs `Authorization: Bearer <Supabase access token>` (in the frontend: `supabase.auth.getSession()` → `session.access_token`). Users can only access their own business.

| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/setup` | body `{ business_name? }`; creates or returns the user's business |
| GET | `/api/auth/me` | user + business (or null) |
| GET | `/api/calls?business_id=&status=&page=&limit=&search=&from_date=&to_date=` | paginated list |
| GET | `/api/calls/stats/overview?business_id=` | last 30 days |
| GET | `/api/calls/:id` | single call |
| GET | `/api/calls/:id/recording` | streams the MP3 (Twilio recordings need auth, so they're proxied) |
| GET / PATCH | `/api/settings/:businessId` | PATCH merges `settings`; validates phone numbers (E.164) |
| GET | `/api/billing/:businessId/usage?month=YYYY-MM` | |
| GET | `/api/billing/:businessId/history` | last 12 months |

The frontend can also read `businesses`, `calls`, `usage` and `caller_contacts` straight from Supabase (RLS: read-only, except contacts, which are editable).

## Call flow

incoming → GDPR consent prompt (press 1) → dial the business phone (recorded in dual-channel only with consent) → if missed: WhatsApp alert + auto-reply + voicemail → recording → Deepgram transcript (Caller/Business labels) → Claude summary → WhatsApp summary.

Free plan: once `free_calls_used >= free_calls_limit`, calls still connect, but recording, transcription and AI are switched off.

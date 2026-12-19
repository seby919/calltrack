const express = require('express');
const { Readable } = require('stream');
const { supabaseAdmin } = require('../config/supabase');
const { requireAuth, requireBusinessAccess, getOwnedBusiness } = require('../middleware/auth');
const { HttpError } = require('../utils/errors');

const router = express.Router();
router.use(requireAuth);

const CALL_STATUSES = ['ringing', 'in-progress', 'completed', 'missed', 'busy', 'no-answer', 'failed', 'canceled'];

// Strip characters that have meaning in PostgREST filter syntax.
const sanitizeSearch = (s) => String(s).replace(/[,()*%\\:."']/g, ' ').trim().slice(0, 100);

// GET /api/calls?business_id=...&status=&page=&limit=&search=&from_date=&to_date=
router.get('/', requireBusinessAccess, async (req, res) => {
  const { status, search, from_date, to_date } = req.query;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

  let query = supabaseAdmin
    .from('calls')
    .select('*', { count: 'exact' })
    .eq('business_id', req.business.id)
    .order('created_at', { ascending: false })
    .range((page - 1) * limit, page * limit - 1);

  if (status) {
    if (!CALL_STATUSES.includes(status)) throw new HttpError(400, 'Invalid status');
    query = query.eq('status', status);
  }
  if (search) {
    const term = sanitizeSearch(search);
    if (term) query = query.or(`caller_number.ilike.*${term}*,caller_name.ilike.*${term}*,summary.ilike.*${term}*`);
  }
  if (from_date) query = query.gte('created_at', from_date);
  if (to_date) query = query.lte('created_at', to_date);

  const { data, count, error } = await query;
  if (error) throw error;

  res.json({
    calls: data,
    total: count || 0,
    page,
    totalPages: Math.ceil((count || 0) / limit),
  });
});

// GET /api/calls/stats/overview?business_id=... - last 30 days
// (Defined before /:id so "stats" is never treated as an id.)
router.get('/stats/overview', requireBusinessAccess, async (req, res) => {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const { data: calls30, error } = await supabaseAdmin
    .from('calls')
    .select('status, duration, sentiment, is_repeat_caller')
    .eq('business_id', req.business.id)
    .gte('created_at', thirtyDaysAgo);
  if (error) throw error;

  const calls = calls30 || [];
  const totalCalls = calls.length;
  const answered = calls.filter((c) => c.status === 'completed');
  const missedCalls = calls.filter((c) => c.status === 'missed').length;
  const avgDuration = answered.length > 0
    ? Math.round(answered.reduce((s, c) => s + (c.duration || 0), 0) / answered.length)
    : 0;

  const sentiments = { positive: 0, negative: 0, neutral: 0 };
  calls.forEach((c) => { if (c.sentiment in sentiments) sentiments[c.sentiment]++; });

  res.json({
    totalCalls,
    answeredCalls: answered.length,
    missedCalls,
    missedRate: totalCalls > 0 ? Math.round((missedCalls / totalCalls) * 100) : 0,
    avgDuration,
    repeatCallers: calls.filter((c) => c.is_repeat_caller).length,
    sentiments,
    period: '30d',
  });
});

async function getOwnedCall(req) {
  const { data: call, error } = await supabaseAdmin
    .from('calls')
    .select('*')
    .eq('id', req.params.id)
    .maybeSingle();
  if (error || !call) throw new HttpError(404, 'Call not found');
  await getOwnedBusiness(req.user.email, call.business_id).catch(() => {
    throw new HttpError(404, 'Call not found');
  });
  return call;
}

// GET /api/calls/:id
router.get('/:id', async (req, res) => {
  res.json(await getOwnedCall(req));
});

// GET /api/calls/:id/recording - streams the audio. Twilio recording URLs need our
// credentials, so the dashboard plays recordings through this proxy.
router.get('/:id/recording', async (req, res) => {
  const call = await getOwnedCall(req);
  if (!call.recording_url) throw new HttpError(404, 'No recording for this call');

  const auth = Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
  const upstream = await fetch(call.recording_url, { headers: { Authorization: `Basic ${auth}` } });
  if (!upstream.ok || !upstream.body) throw new HttpError(502, 'Could not fetch recording');

  res.set('Content-Type', 'audio/mpeg');
  res.set('Cache-Control', 'private, max-age=3600');
  const length = upstream.headers.get('content-length');
  if (length) res.set('Content-Length', length);
  Readable.fromWeb(upstream.body).pipe(res);
});

module.exports = router;

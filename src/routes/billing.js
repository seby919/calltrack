const express = require('express');
const { supabaseAdmin } = require('../config/supabase');
const { requireAuth, requireBusinessAccess } = require('../middleware/auth');
const { HttpError } = require('../utils/errors');

const router = express.Router();
router.use(requireAuth);

const EMPTY_USAGE = {
  total_calls: 0, total_minutes: 0, total_recordings: 0, total_transcriptions: 0,
  total_summaries: 0, total_missed: 0, total_cost: 0,
};

// GET /api/billing/:businessId/usage?month=2026-12
router.get('/:businessId/usage', requireBusinessAccess, async (req, res) => {
  const month = req.query.month || new Date().toISOString().substring(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'month must be YYYY-MM');

  const { data: usage, error } = await supabaseAdmin
    .from('usage')
    .select('*')
    .eq('business_id', req.business.id)
    .eq('month', month)
    .maybeSingle();
  if (error) throw error;

  const b = req.business;
  const limit = b.free_calls_limit ?? 25;
  const used = b.free_calls_used || 0;

  res.json({
    month,
    usage: usage || { ...EMPTY_USAGE, month },
    plan: b.plan || 'free',
    freeCallsUsed: used,
    freeCallsLimit: limit,
    freeCallsRemaining: Math.max(0, limit - used),
    overFreeLimit: b.plan === 'free' && used >= limit,
  });
});

// GET /api/billing/:businessId/history - last 12 months
router.get('/:businessId/history', requireBusinessAccess, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('usage')
    .select('*')
    .eq('business_id', req.business.id)
    .order('month', { ascending: false })
    .limit(12);

  if (error) throw error;
  res.json(data || []);
});

module.exports = router;

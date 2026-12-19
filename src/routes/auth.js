const express = require('express');
const { supabaseAdmin } = require('../config/supabase');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

// POST /api/auth/setup - create or fetch the business for the signed-in user.
// The email comes from the verified Supabase token, never from the request body.
router.post('/setup', requireAuth, async (req, res) => {
  const email = req.user.email;
  const businessName = typeof req.body?.business_name === 'string'
    ? req.body.business_name.trim().slice(0, 200)
    : '';

  const { data: existing, error: findErr } = await supabaseAdmin
    .from('businesses')
    .select('*')
    .eq('owner_email', email)
    .maybeSingle();
  if (findErr) throw findErr;

  if (existing) return res.json({ business: existing, isNew: false });

  const { data: business, error } = await supabaseAdmin
    .from('businesses')
    .insert({ name: businessName || `${email}'s Business`, owner_email: email })
    .select()
    .single();

  if (error) {
    // Two setup requests raced: return the one that won.
    if (error.code === '23505') {
      const { data: winner } = await supabaseAdmin.from('businesses').select('*').eq('owner_email', email).single();
      return res.json({ business: winner, isNew: false });
    }
    throw error;
  }

  res.status(201).json({ business, isNew: true });
});

// GET /api/auth/me - the signed-in user and their business (null if not set up yet)
router.get('/me', requireAuth, async (req, res) => {
  const { data: business, error } = await supabaseAdmin
    .from('businesses')
    .select('*')
    .eq('owner_email', req.user.email)
    .maybeSingle();
  if (error) throw error;
  res.json({ user: req.user, business: business || null });
});

module.exports = router;

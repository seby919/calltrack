const express = require('express');
const { supabaseAdmin } = require('../config/supabase');
const { requireAuth, requireBusinessAccess } = require('../middleware/auth');
const { HttpError } = require('../utils/errors');

const router = express.Router();
router.use(requireAuth);

const E164 = /^\+[1-9]\d{6,14}$/;

// Known settings keys and their expected types. Unknown keys are rejected.
const SETTINGS_SCHEMA = {
  recording_enabled: 'boolean',
  transcription_enabled: 'boolean',
  ai_summary_enabled: 'boolean',
  whatsapp_alerts_enabled: 'boolean',
  gdpr_consent_message: 'string',
  language: 'string',
  timezone: 'string',
  auto_reply_missed: 'boolean',
  auto_reply_message: 'string',
};

function validateSettings(settings) {
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
    throw new HttpError(400, 'settings must be an object');
  }
  for (const [key, value] of Object.entries(settings)) {
    if (!(key in SETTINGS_SCHEMA)) throw new HttpError(400, `Unknown setting: ${key}`);
    if (typeof value !== SETTINGS_SCHEMA[key]) throw new HttpError(400, `${key} must be a ${SETTINGS_SCHEMA[key]}`);
    if (typeof value === 'string' && value.length > 1000) throw new HttpError(400, `${key} is too long`);
  }
  if (settings.timezone) {
    try { new Intl.DateTimeFormat('en-GB', { timeZone: settings.timezone }); }
    catch { throw new HttpError(400, 'Invalid timezone'); }
  }
}

// GET /api/settings/:businessId
router.get('/:businessId', requireBusinessAccess, (req, res) => {
  res.json(req.business);
});

// PATCH /api/settings/:businessId
// `settings` is merged into the existing settings, so partial updates are fine.
// twilio_number and plan are NOT editable here (assigned by admin / billing).
router.patch('/:businessId', requireBusinessAccess, async (req, res) => {
  const body = req.body || {};
  const updates = {};

  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim()) throw new HttpError(400, 'name must be a non-empty string');
    updates.name = body.name.trim().slice(0, 200);
  }
  if (body.phone_number !== undefined) {
    if (body.phone_number !== null && !E164.test(body.phone_number)) {
      throw new HttpError(400, 'phone_number must be in E.164 format, e.g. +40712345678');
    }
    updates.phone_number = body.phone_number;
  }
  if (body.whatsapp_numbers !== undefined) {
    if (!Array.isArray(body.whatsapp_numbers) || body.whatsapp_numbers.length > 10 ||
        !body.whatsapp_numbers.every((n) => typeof n === 'string' && E164.test(n))) {
      throw new HttpError(400, 'whatsapp_numbers must be up to 10 E.164 numbers');
    }
    updates.whatsapp_numbers = body.whatsapp_numbers;
  }
  if (body.whatsapp_group_id !== undefined) {
    if (body.whatsapp_group_id !== null && typeof body.whatsapp_group_id !== 'string') {
      throw new HttpError(400, 'whatsapp_group_id must be a string');
    }
    updates.whatsapp_group_id = body.whatsapp_group_id;
  }
  if (body.settings !== undefined) {
    validateSettings(body.settings);
    updates.settings = { ...(req.business.settings || {}), ...body.settings };
  }

  if (Object.keys(updates).length === 0) throw new HttpError(400, 'No valid fields to update');

  const { data, error } = await supabaseAdmin
    .from('businesses')
    .update(updates)
    .eq('id', req.business.id)
    .select()
    .single();

  if (error) throw error;
  res.json(data);
});

module.exports = router;

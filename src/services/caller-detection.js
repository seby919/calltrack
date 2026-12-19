const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');

const EMPTY = { isRepeat: false, totalCalls: 0, name: null, tags: [], notes: null };

// Registers this call against the caller's contact (atomic upsert in Postgres, so two
// simultaneous calls from the same number can't race) and reports prior history.
async function detectRepeatCaller(businessId, phoneNumber) {
  try {
    const { data, error } = await supabaseAdmin.rpc('register_caller', {
      p_business_id: businessId,
      p_phone: phoneNumber,
    });
    if (error) throw error;

    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return EMPTY;

    const previous = row.previous_calls || 0;
    return {
      isRepeat: previous > 0,
      totalCalls: previous,
      name: row.contact_name || null,
      tags: row.contact_tags || [],
      notes: row.contact_notes || null,
    };
  } catch (err) {
    logger.error('Repeat caller detection error:', err.message || err);
    return EMPTY;
  }
}

module.exports = { detectRepeatCaller };

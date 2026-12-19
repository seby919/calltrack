const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');

// Approximate costs per unit (USD)
const COSTS = {
  TWILIO_RECORDING_PER_MIN: 0.0025,
  DEEPGRAM_NOVA2_PER_MIN: 0.0043,
};

const round6 = (n) => Math.round(n * 1e6) / 1e6;

// Recompute this call's cost. Idempotent: Twilio fires several callbacks per call
// (dial status, recording status), and each one may call this safely.
async function trackCallCost(callSid) {
  try {
    const { data: call } = await supabaseAdmin
      .from('calls')
      .select('*')
      .eq('twilio_call_sid', callSid)
      .maybeSingle();

    if (!call) return;

    const billableSeconds = call.recording_duration || call.duration || 0;
    const durationMin = Math.ceil(billableSeconds / 60);

    const costRecording = call.recording_url ? durationMin * COSTS.TWILIO_RECORDING_PER_MIN : 0;
    const costTranscription = call.transcription ? durationMin * COSTS.DEEPGRAM_NOVA2_PER_MIN : 0;
    const costSummary = Number(call.cost_summary) || 0; // set from real token usage
    const costTotal = costRecording + costTranscription + costSummary;

    await supabaseAdmin
      .from('calls')
      .update({
        cost_recording: round6(costRecording),
        cost_transcription: round6(costTranscription),
        cost_total: round6(costTotal),
      })
      .eq('id', call.id);

    // Free-tier counter: incremented at most once per call (atomic in Postgres).
    const { error: countErr } = await supabaseAdmin.rpc('count_call_usage', { p_call_id: call.id });
    if (countErr) logger.error('count_call_usage error:', countErr.message);

    await recomputeMonthlyUsage(call.business_id, call.created_at);

    logger.info(`Cost tracked for ${callSid}: $${costTotal.toFixed(4)}`);
  } catch (err) {
    logger.error('Cost tracking error:', err);
  }
}

// Rebuild the monthly aggregate from the calls table, so repeated callbacks never double count.
async function recomputeMonthlyUsage(businessId, when) {
  const date = new Date(when || Date.now());
  const month = date.toISOString().substring(0, 7);
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString();
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString();

  const { data: calls, error } = await supabaseAdmin
    .from('calls')
    .select('status, duration, recording_duration, recording_url, transcription, summary, cost_total')
    .eq('business_id', businessId)
    .gte('created_at', start)
    .lt('created_at', end);

  if (error) throw error;

  const totals = (calls || []).reduce((t, c) => {
    t.total_calls++;
    t.total_minutes += Math.ceil((c.duration || c.recording_duration || 0) / 60);
    if (c.recording_url) t.total_recordings++;
    if (c.transcription) t.total_transcriptions++;
    if (c.summary) t.total_summaries++;
    if (c.status === 'missed') t.total_missed++;
    t.total_cost += Number(c.cost_total) || 0;
    return t;
  }, {
    total_calls: 0, total_minutes: 0, total_recordings: 0, total_transcriptions: 0,
    total_summaries: 0, total_missed: 0, total_cost: 0,
  });

  totals.total_cost = Math.round(totals.total_cost * 1e4) / 1e4;

  const { error: upsertErr } = await supabaseAdmin
    .from('usage')
    .upsert({ business_id: businessId, month, ...totals }, { onConflict: 'business_id,month' });

  if (upsertErr) throw upsertErr;
}

module.exports = { trackCallCost, recomputeMonthlyUsage };

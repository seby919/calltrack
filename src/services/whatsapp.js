const { twilioClient } = require('../config/twilio');
const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');
const { maskPhone } = require('../utils/gdpr');

function whatsappFrom(business) {
  if (process.env.WHATSAPP_FROM) {
    return process.env.WHATSAPP_FROM.startsWith('whatsapp:')
      ? process.env.WHATSAPP_FROM
      : `whatsapp:${process.env.WHATSAPP_FROM}`;
  }
  return `whatsapp:${business.twilio_number}`;
}

async function sendToAll(business, body) {
  const numbers = business.whatsapp_numbers || [];
  let sent = 0;
  for (const number of numbers) {
    try {
      await twilioClient.messages.create({
        body,
        from: whatsappFrom(business),
        to: `whatsapp:${number}`,
      });
      sent++;
    } catch (err) {
      logger.error(`Failed to send WhatsApp to ${maskPhone(number)}:`, err.message);
    }
  }
  return sent;
}

function callerLabel(call) {
  return call.caller_name ? `${call.caller_name} (${call.caller_number})` : call.caller_number;
}

async function sendMissedCallAlert(call) {
  try {
    const business = call.businesses;
    if (!business) return;

    const repeatInfo = call.is_repeat_caller
      ? `\n*REPEAT CALLER* - ${call.previous_call_count} previous calls`
      : '\nFirst time caller';

    const time = new Date(call.created_at).toLocaleString('en-GB', {
      timeZone: business.settings?.timezone || 'Europe/Bucharest',
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: 'short',
    });

    const message = `*MISSED CALL ALERT*\n\nFrom: ${callerLabel(call)}${repeatInfo}\nTime: ${time}\nTo: ${call.called_number}\n\nCall back ASAP - leads go cold fast.`;

    const sent = await sendToAll(business, message);

    if (sent > 0) {
      await supabaseAdmin.from('calls').update({ whatsapp_alert_sent: true }).eq('id', call.id);
    }
    logger.info(`Missed call alert for call ${call.id}: sent to ${sent} number(s)`);
  } catch (err) {
    logger.error('WhatsApp missed call alert error:', err);
  }
}

async function sendCallSummaryAlert(call) {
  try {
    const business = call.businesses;
    if (!business || !call.summary) return;

    const sentiment = call.sentiment === 'positive' ? 'Positive'
      : call.sentiment === 'negative' ? 'NEGATIVE - Needs attention'
      : 'Neutral';

    const topics = (call.key_topics || []).join(', ') || 'None';
    const actions = (call.action_items || []).map((a, i) => `${i + 1}. ${a}`).join('\n') || 'None';

    const seconds = call.duration || call.recording_duration || 0;
    const header = call.is_voicemail ? '*NEW VOICEMAIL*' : '*CALL SUMMARY*';

    const message = `${header}\n\nFrom: ${callerLabel(call)}\nDuration: ${Math.floor(seconds / 60)}m ${seconds % 60}s\nSentiment: ${sentiment}\n\n*Summary:*\n${call.summary}\n\n*Topics:* ${topics}\n\n*Action Items:*\n${actions}`;

    await sendToAll(business, message);
  } catch (err) {
    logger.error('WhatsApp summary alert error:', err);
  }
}

// Auto-reply to a missed caller. Note: outside a 24h customer-initiated session,
// WhatsApp only delivers pre-approved template messages; free-form text works in the sandbox.
async function sendAutoReply(call) {
  try {
    const business = call.businesses;
    if (!business) return;
    const message = business.settings?.auto_reply_message ||
      'Sorry we missed your call! We will get back to you shortly.';

    await twilioClient.messages.create({
      body: message,
      from: whatsappFrom(business),
      to: `whatsapp:${call.caller_number}`,
    });
    logger.info(`Auto-reply sent to ${maskPhone(call.caller_number)}`);
  } catch (err) {
    logger.error('Auto-reply error:', err.message);
  }
}

module.exports = { sendMissedCallAlert, sendCallSummaryAlert, sendAutoReply };

// Twilio webhooks: the whole call lifecycle.
//
// Flow:
//   /voice/incoming   -> create call record, ask for GDPR recording consent (if enabled)
//   /voice/consent    -> store consent, go to /voice/connect
//   /voice/connect    -> <Dial> the business phone (recorded only with consent),
//                        or voicemail if no phone is configured
//   /voice/status     -> <Dial> action: answered / missed. On missed: alerts + voicemail
//   /voice/call-status-> number's Status Callback: final state (catches hang-ups before connect)
//   /recording/status -> recording ready: transcribe, summarize, WhatsApp summary
//
// Slow work (Deepgram, Claude, WhatsApp) runs AFTER the response is sent, so Twilio never
// hits its 15s timeout and retries.
const express = require('express');
const twilio = require('twilio');
const { supabaseAdmin } = require('../config/supabase');
const { transcribeRecording } = require('../services/transcription');
const { summarizeCall } = require('../services/summarization');
const { sendMissedCallAlert, sendCallSummaryAlert, sendAutoReply } = require('../services/whatsapp');
const { detectRepeatCaller } = require('../services/caller-detection');
const { trackCallCost } = require('../services/cost-tracker');
const { validateTwilioSignature } = require('../middleware/twilio-signature');
const { consentMessage, isConsentGiven, shouldRequestConsent, maskPhone } = require('../utils/gdpr');
const logger = require('../utils/logger');

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

router.use(validateTwilioSignature);

const url = (path) => `${process.env.BASE_URL.replace(/\/$/, '')}/webhooks${path}`;
const sendTwiml = (res, twiml) => res.type('text/xml').send(twiml.toString());

// Run work after the HTTP response; never let it crash the process.
function background(label, fn) {
  setImmediate(() => {
    Promise.resolve()
      .then(fn)
      .catch((err) => logger.error(`${label} failed:`, err));
  });
}

async function getCallWithBusiness(callSid) {
  const { data } = await supabaseAdmin
    .from('calls')
    .select('*, businesses(*)')
    .eq('twilio_call_sid', callSid)
    .maybeSingle();
  return data;
}

function isOverFreeLimit(business) {
  return business.plan === 'free' && (business.free_calls_used || 0) >= (business.free_calls_limit || 25);
}

function voicemailAllowed(call) {
  const settings = call.businesses?.settings || {};
  return Boolean(settings.recording_enabled) && !call.over_free_limit;
}

function addVoicemail(twiml) {
  twiml.say('No one is available to take your call. Please leave a message after the beep.');
  twiml.record({
    maxLength: 120,
    playBeep: true,
    action: url('/voice/voicemail-done'),
    method: 'POST',
    recordingStatusCallback: url('/recording/status?voicemail=true'),
    recordingStatusCallbackMethod: 'POST',
    recordingStatusCallbackEvent: 'completed',
  });
}

// POST /webhooks/voice/incoming - a call comes in to a tracking number
router.post('/voice/incoming', async (req, res) => {
  const { CallSid, From, To } = req.body;
  logger.info(`Incoming call: ${CallSid} from ${maskPhone(From)} to ${To}`);
  const twiml = new VoiceResponse();

  try {
    const { data: business, error: bizErr } = await supabaseAdmin
      .from('businesses')
      .select('*')
      .eq('twilio_number', To)
      .maybeSingle();
    if (bizErr) throw bizErr;

    if (!business) {
      logger.error(`No business found for number ${To}`);
      twiml.say('Sorry, this number is not configured.');
      return sendTwiml(res, twiml);
    }

    const overFreeLimit = isOverFreeLimit(business);
    if (overFreeLimit) logger.warn(`Business ${business.id} is over its free call limit; recording/AI disabled`);

    // Twilio may retry this webhook; only register the caller once per CallSid.
    const { data: existing } = await supabaseAdmin
      .from('calls').select('id').eq('twilio_call_sid', CallSid).maybeSingle();

    if (!existing) {
      const callerInfo = await detectRepeatCaller(business.id, From);
      const { error } = await supabaseAdmin.from('calls').insert({
        business_id: business.id,
        twilio_call_sid: CallSid,
        caller_number: From,
        called_number: To,
        direction: 'inbound',
        status: 'ringing',
        is_repeat_caller: callerInfo.isRepeat,
        previous_call_count: callerInfo.totalCalls,
        caller_name: callerInfo.name || null,
        over_free_limit: overFreeLimit,
      });
      if (error && error.code !== '23505') throw error; // 23505 = duplicate (concurrent retry)
    }

    const settings = business.settings || {};
    if (shouldRequestConsent(settings, { overFreeLimit })) {
      const gather = twiml.gather({
        numDigits: 1,
        action: url('/voice/consent'),
        method: 'POST',
        timeout: 5,
      });
      gather.say(consentMessage(settings));
    }
    // No input / recording disabled: connect without recording.
    twiml.redirect({ method: 'POST' }, url('/voice/connect?record=false'));

    sendTwiml(res, twiml);
  } catch (err) {
    logger.error('Incoming call error:', err);
    const fail = new VoiceResponse();
    fail.say('We are experiencing technical difficulties. Please try again later.');
    sendTwiml(res, fail);
  }
});

// POST /webhooks/voice/consent - result of the GDPR consent <Gather>
router.post('/voice/consent', async (req, res) => {
  const { Digits, CallSid } = req.body;
  const twiml = new VoiceResponse();
  const consent = isConsentGiven(Digits);

  try {
    if (consent) {
      await supabaseAdmin.from('calls').update({ gdpr_consent: true }).eq('twilio_call_sid', CallSid);
    }
  } catch (err) {
    logger.error('Consent update error:', err);
  }

  twiml.redirect({ method: 'POST' }, url(`/voice/connect?record=${consent ? 'true' : 'false'}`));
  sendTwiml(res, twiml);
});

// POST /webhooks/voice/connect - connect to the business phone, or voicemail
router.post('/voice/connect', async (req, res) => {
  const callSid = req.body.CallSid;
  const twiml = new VoiceResponse();

  try {
    const call = await getCallWithBusiness(callSid);
    if (!call) throw new Error(`Call ${callSid} not found`);

    // Only record if the caller actually consented (never trust the query string alone).
    const record = req.query.record === 'true' && call.gdpr_consent && !call.over_free_limit;
    const business = call.businesses;

    if (business?.phone_number) {
      const dialOptions = {
        action: url('/voice/status'),
        method: 'POST',
        timeout: 30,
        callerId: call.caller_number, // show the real caller to the business
      };
      if (record) {
        // Dual-channel: caller and business on separate channels -> clean speaker labels
        dialOptions.record = 'record-from-answer-dual';
        dialOptions.recordingStatusCallback = url('/recording/status');
        dialOptions.recordingStatusCallbackMethod = 'POST';
        dialOptions.recordingStatusCallbackEvent = 'completed';
      }
      twiml.dial(dialOptions).number(business.phone_number);
    } else if (voicemailAllowed(call)) {
      addVoicemail(twiml);
    } else {
      twiml.say('No one is available to take your call. Please try again later.');
      twiml.hangup();
    }

    await supabaseAdmin.from('calls').update({ status: 'in-progress' }).eq('twilio_call_sid', callSid);
    sendTwiml(res, twiml);
  } catch (err) {
    logger.error('Connect error:', err);
    const fail = new VoiceResponse();
    fail.say('We are experiencing difficulties connecting your call.');
    sendTwiml(res, fail);
  }
});

// POST /webhooks/voice/status - <Dial> action: the business answered or not
router.post('/voice/status', async (req, res) => {
  const { CallSid, CallStatus, DialCallStatus, DialCallDuration, CallDuration } = req.body;
  const finalStatus = DialCallStatus || CallStatus;
  const isMissed = ['no-answer', 'busy', 'canceled', 'failed'].includes(finalStatus);
  logger.info(`Dial result: ${CallSid} -> ${finalStatus}`);

  const twiml = new VoiceResponse();
  let call = null;

  try {
    await supabaseAdmin
      .from('calls')
      .update({
        status: isMissed ? 'missed' : 'completed',
        duration: parseInt(DialCallDuration || CallDuration, 10) || 0,
      })
      .eq('twilio_call_sid', CallSid);

    call = await getCallWithBusiness(CallSid);

    // Missed: let the caller leave a voicemail (if the caller is still on the line).
    if (isMissed && finalStatus !== 'canceled' && call && voicemailAllowed(call)) {
      addVoicemail(twiml);
    } else {
      twiml.hangup();
    }
  } catch (err) {
    logger.error('Dial status error:', err);
    twiml.hangup();
  }

  sendTwiml(res, twiml);

  background(`Post-call processing ${CallSid}`, async () => {
    if (isMissed && call) await handleMissedCall(call);
    await trackCallCost(CallSid);
  });
});

// POST /webhooks/voice/voicemail-done - <Record> action; just end the call
router.post('/voice/voicemail-done', (req, res) => {
  const twiml = new VoiceResponse();
  twiml.say('Thank you. Goodbye.');
  twiml.hangup();
  sendTwiml(res, twiml);
});

// POST /webhooks/voice/call-status - set this as the Twilio number's "Call status changes"
// callback. Catches calls that ended before reaching <Dial> (e.g. hang-up during the consent prompt).
router.post('/voice/call-status', async (req, res) => {
  const { CallSid, CallStatus, CallDuration } = req.body;
  res.sendStatus(204);

  if (!['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(CallStatus)) return;

  background(`Final call status ${CallSid}`, async () => {
    const call = await getCallWithBusiness(CallSid);
    if (!call) return;

    // Still 'ringing' / 'in-progress' means <Dial> never reported: the caller hung up first.
    // Count it as missed (an abandoned call is still a lead) unless it was a voicemail.
    if (['ringing', 'in-progress'].includes(call.status)) {
      const update = { status: call.recording_sid ? 'completed' : 'missed' };
      if (!call.duration) update.duration = parseInt(CallDuration, 10) || 0;
      await supabaseAdmin.from('calls').update(update).eq('id', call.id);
      if (update.status === 'missed') await handleMissedCall({ ...call, ...update });
    }

    await trackCallCost(CallSid);
  });
});

async function handleMissedCall(call) {
  if (call.whatsapp_alert_sent) return; // already alerted (callbacks can repeat)
  const settings = call.businesses?.settings || {};
  if (settings.whatsapp_alerts_enabled) await sendMissedCallAlert(call);
  if (settings.auto_reply_missed) await sendAutoReply(call);
}

// POST /webhooks/recording/status - a recording (call or voicemail) is ready
router.post('/recording/status', (req, res) => {
  const { CallSid, RecordingSid, RecordingUrl, RecordingStatus, RecordingDuration, RecordingChannels } = req.body;
  const isVoicemail = req.query.voicemail === 'true';
  logger.info(`Recording ${RecordingStatus}: ${RecordingSid} for call ${CallSid}`);

  res.sendStatus(204);
  if (RecordingStatus !== 'completed') return;

  background(`Recording processing ${CallSid}`, () =>
    processRecording({
      callSid: CallSid,
      recordingSid: RecordingSid,
      recordingUrl: `${RecordingUrl}.mp3`,
      recordingDuration: parseInt(RecordingDuration, 10) || 0,
      dualChannel: parseInt(RecordingChannels, 10) === 2,
      isVoicemail,
    })
  );
});

async function processRecording({ callSid, recordingSid, recordingUrl, recordingDuration, dualChannel, isVoicemail }) {
  const before = await getCallWithBusiness(callSid);
  if (!before) return;

  // Idempotency: Twilio can deliver the same callback twice.
  if (before.recording_sid === recordingSid && before.transcription) return;

  await supabaseAdmin
    .from('calls')
    .update({
      recording_url: recordingUrl,
      recording_sid: recordingSid,
      recording_duration: recordingDuration,
      ...(isVoicemail && { is_voicemail: true }),
    })
    .eq('id', before.id);

  const call = { ...before, recording_url: recordingUrl, is_voicemail: isVoicemail || before.is_voicemail };
  const settings = call.businesses?.settings || {};

  if (settings.transcription_enabled && !call.over_free_limit) {
    logger.info(`Transcribing ${callSid}`);
    const { transcript } = await transcribeRecording(recordingUrl, settings.language || 'en', { dualChannel });

    if (transcript) {
      await supabaseAdmin.from('calls').update({ transcription: transcript }).eq('id', call.id);

      if (settings.ai_summary_enabled) {
        logger.info(`Summarizing ${callSid}`);
        const result = await summarizeCall(transcript, {
          callerNumber: call.caller_number,
          callerName: call.caller_name,
          isRepeat: call.is_repeat_caller,
          previousCalls: call.previous_call_count,
          isVoicemail: call.is_voicemail,
          businessName: call.businesses?.name,
          language: settings.language,
        });

        await supabaseAdmin
          .from('calls')
          .update({
            summary: result.summary,
            sentiment: result.sentiment,
            key_topics: result.keyTopics,
            action_items: result.actionItems,
            cost_summary: result.cost,
          })
          .eq('id', call.id);

        if (settings.whatsapp_alerts_enabled) {
          const updated = await getCallWithBusiness(callSid);
          if (updated) await sendCallSummaryAlert(updated);
        }
      }
    }
  }

  await trackCallCost(callSid);
}

module.exports = router;

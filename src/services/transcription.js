// Deepgram transcription.
// Twilio recordings require HTTP auth by default, so Deepgram cannot fetch the URL itself.
// We download the audio with our Twilio credentials and upload the bytes to Deepgram's
// REST API (stable across Deepgram SDK major versions, so no SDK dependency).
const logger = require('../utils/logger');

const DEEPGRAM_URL = 'https://api.deepgram.com/v1/listen';

async function downloadTwilioRecording(recordingUrl) {
  const auth = Buffer.from(
    `${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`
  ).toString('base64');

  const res = await fetch(recordingUrl, { headers: { Authorization: `Basic ${auth}` } });
  if (!res.ok) throw new Error(`Recording download failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// Turn Deepgram utterances into a readable "Speaker: text" transcript.
// Dual-channel recordings (from <Dial record="record-from-answer-dual">): channel 0 is the
// caller, channel 1 is the business. Mono recordings (voicemail) fall back to diarization.
function formatTranscript(results, { dualChannel }) {
  const utterances = results?.utterances;
  if (Array.isArray(utterances) && utterances.length > 0) {
    return utterances
      .slice()
      .sort((a, b) => a.start - b.start)
      .map((u) => {
        const speaker = dualChannel
          ? (u.channel === 0 ? 'Caller' : 'Business')
          : `Speaker ${(u.speaker ?? 0) + 1}`;
        return `${speaker}: ${u.transcript}`;
      })
      .join('\n');
  }

  const alt = results?.channels?.[0]?.alternatives?.[0];
  return alt?.paragraphs?.transcript || alt?.transcript || null;
}

/**
 * @param {string} recordingUrl Twilio recording URL (.mp3)
 * @param {string} language e.g. 'en', 'ro'
 * @param {{dualChannel?: boolean}} opts
 * @returns {Promise<{transcript: string|null, durationSec: number}>}
 */
async function transcribeRecording(recordingUrl, language = 'en', { dualChannel = false } = {}) {
  try {
    const audio = await downloadTwilioRecording(recordingUrl);

    const params = new URLSearchParams({
      model: process.env.DEEPGRAM_MODEL || 'nova-2',
      language,
      smart_format: 'true',
      punctuate: 'true',
      paragraphs: 'true',
      utterances: 'true',
    });
    if (dualChannel) params.set('multichannel', 'true');
    else params.set('diarize', 'true');

    const res = await fetch(`${DEEPGRAM_URL}?${params}`, {
      method: 'POST',
      headers: {
        Authorization: `Token ${process.env.DEEPGRAM_API_KEY}`,
        'Content-Type': 'audio/mpeg',
      },
      body: audio,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Deepgram HTTP ${res.status}: ${body.slice(0, 300)}`);
    }

    const data = await res.json();
    const transcript = formatTranscript(data.results, { dualChannel });
    const durationSec = Math.round(data.metadata?.duration || 0);

    if (!transcript) logger.warn('Deepgram returned an empty transcript');
    return { transcript: transcript || null, durationSec };
  } catch (err) {
    logger.error('Transcription error:', err.message);
    return { transcript: null, durationSec: 0 };
  }
}

module.exports = { transcribeRecording };

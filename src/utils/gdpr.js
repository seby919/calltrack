// GDPR helpers for the recording-consent flow.

const DEFAULT_CONSENT_MESSAGE =
  'This call may be recorded for quality purposes. Press 1 to consent or hang up to decline.';

function consentMessage(settings = {}) {
  return settings.gdpr_consent_message || DEFAULT_CONSENT_MESSAGE;
}

// Only digit "1" counts as consent. Silence or any other key = no consent.
function isConsentGiven(digits) {
  return String(digits || '').trim() === '1';
}

// Whether we should ask for recording consent at all on this call.
function shouldRequestConsent(settings = {}, { overFreeLimit = false } = {}) {
  return Boolean(settings.recording_enabled) && !overFreeLimit;
}

// Mask a phone number for logs: +40712345678 -> +407*****678
function maskPhone(phone) {
  if (!phone || phone.length < 7) return phone || '';
  return phone.slice(0, 4) + '*'.repeat(phone.length - 7) + phone.slice(-3);
}

module.exports = { DEFAULT_CONSENT_MESSAGE, consentMessage, isConsentGiven, shouldRequestConsent, maskPhone };

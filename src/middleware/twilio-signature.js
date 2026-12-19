// Verifies the X-Twilio-Signature header so only Twilio can hit /webhooks.
// Without this anyone could POST fake calls, trigger WhatsApp sends, or burn AI credits.
const twilio = require('twilio');
const logger = require('../utils/logger');

function validateTwilioSignature(req, res, next) {
  if (process.env.TWILIO_VALIDATE_SIGNATURE === 'false') return next();

  const signature = req.get('x-twilio-signature');
  // Twilio signs the exact public URL it called. Behind Railway's proxy we rebuild it from BASE_URL.
  const url = `${process.env.BASE_URL.replace(/\/$/, '')}${req.originalUrl}`;

  const valid = signature && twilio.validateRequest(
    process.env.TWILIO_AUTH_TOKEN,
    signature,
    url,
    req.body || {}
  );

  if (!valid) {
    logger.warn(`Rejected webhook with invalid Twilio signature: ${req.originalUrl}`);
    return res.status(403).send('Invalid signature');
  }
  next();
}

module.exports = { validateTwilioSignature };

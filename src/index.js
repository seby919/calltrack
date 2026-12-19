require('dotenv').config();

const REQUIRED_ENV = [
  'BASE_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY',
  'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'DEEPGRAM_API_KEY', 'ANTHROPIC_API_KEY',
];
const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing required environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { errorHandler, notFound } = require('./utils/errors');
const logger = require('./utils/logger');
const webhookRoutes = require('./routes/webhooks');
const callRoutes = require('./routes/calls');
const authRoutes = require('./routes/auth');
const settingsRoutes = require('./routes/settings');
const billingRoutes = require('./routes/billing');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1); // Railway sits behind a proxy
app.use(helmet());

const allowedOrigins = (process.env.FRONTEND_URL || '').split(',').map((s) => s.trim()).filter(Boolean);
app.use(cors({
  origin: allowedOrigins.length ? allowedOrigins : '*',
  credentials: allowedOrigins.length > 0, // credentials can't be combined with '*'
}));

// Twilio posts application/x-www-form-urlencoded
app.use('/webhooks', express.urlencoded({ extended: false }));
app.use(express.json({ limit: '100kb' }));

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.use('/webhooks', webhookRoutes);
app.use('/api/calls', callRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/billing', billingRoutes);

app.use(notFound);
app.use(errorHandler);

const server = app.listen(PORT, () => {
  logger.info(`CallTrack API running on port ${PORT}`);
});

process.on('unhandledRejection', (err) => logger.error('Unhandled rejection:', err));
process.on('SIGTERM', () => server.close(() => process.exit(0)));

module.exports = app;

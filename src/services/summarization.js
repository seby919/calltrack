const Anthropic = require('@anthropic-ai/sdk');
const logger = require('../utils/logger');

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';

// USD per 1M tokens (input, output). Used for per-call cost tracking.
const PRICING = {
  'claude-haiku-4-5': { input: 1.0, output: 5.0 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-sonnet-5-5': { input: 2.0, output: 10.0 },
};

// Structured outputs guarantee the response matches this schema.
const SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    sentiment: { type: 'string', enum: ['positive', 'negative', 'neutral'] },
    keyTopics: { type: 'array', items: { type: 'string' } },
    actionItems: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'sentiment', 'keyTopics', 'actionItems'],
  additionalProperties: false,
};

const FALLBACK = (summary) => ({
  summary,
  sentiment: 'neutral',
  keyTopics: [],
  actionItems: [],
  cost: 0,
});

function computeCost(usage) {
  const price = PRICING[MODEL];
  if (!price || !usage) return 0;
  return (usage.input_tokens * price.input + usage.output_tokens * price.output) / 1_000_000;
}

async function summarizeCall(transcription, context = {}) {
  try {
    const contextInfo = [];
    if (context.callerName) contextInfo.push(`Caller: ${context.callerName}`);
    if (context.callerNumber) contextInfo.push(`Phone: ${context.callerNumber}`);
    if (context.isRepeat) contextInfo.push(`Repeat caller (${context.previousCalls} previous calls)`);
    if (context.isVoicemail) contextInfo.push('This is a voicemail left by the caller');
    if (context.businessName) contextInfo.push(`Business: ${context.businessName}`);

    const language = context.language && context.language !== 'en'
      ? `Write the summary, topics and action items in the same language as the call (language code: ${context.language}).`
      : '';

    const message = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 1024,
      system: 'You are a call analysis assistant for a small business. You read phone call transcripts and produce short, actionable summaries for the business owner.',
      messages: [{
        role: 'user',
        content: `${contextInfo.length > 0 ? `Context:\n${contextInfo.join('\n')}\n\n` : ''}<transcript>
${transcription}
</transcript>

Analyze this call:
- summary: 2-3 sentences - what the caller wanted, what was discussed, the outcome.
- sentiment: the caller's overall sentiment.
- keyTopics: up to 5 short topics.
- actionItems: up to 5 concrete follow-ups for the business (empty if none).

Focus on what matters to the business: what the caller needs, whether this is a hot lead, whether there is a complaint. ${language}`,
      }],
      output_config: {
        format: { type: 'json_schema', schema: SUMMARY_SCHEMA },
      },
    });

    if (message.stop_reason === 'refusal') {
      logger.warn('Summarization refused by model');
      return FALLBACK('Summary unavailable for this call.');
    }

    const textBlock = message.content.find((b) => b.type === 'text');
    const responseText = textBlock?.text?.trim() || '';

    let parsed;
    try {
      parsed = JSON.parse(responseText);
    } catch {
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return { ...FALLBACK(responseText.substring(0, 500)), cost: computeCost(message.usage) };
      parsed = JSON.parse(jsonMatch[0]);
    }

    return {
      summary: parsed.summary || '',
      sentiment: ['positive', 'negative', 'neutral'].includes(parsed.sentiment) ? parsed.sentiment : 'neutral',
      keyTopics: Array.isArray(parsed.keyTopics) ? parsed.keyTopics.slice(0, 5) : [],
      actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems.slice(0, 5) : [],
      cost: computeCost(message.usage),
    };
  } catch (err) {
    if (err instanceof Anthropic.APIError) {
      logger.error(`Summarization API error ${err.status}:`, err.message);
    } else {
      logger.error('Summarization error:', err);
    }
    return FALLBACK('Summary generation failed');
  }
}

module.exports = { summarizeCall };

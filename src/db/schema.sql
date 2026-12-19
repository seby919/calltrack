-- CallTrack schema. Idempotent: safe to run more than once.

-- Businesses table (each customer/account)
CREATE TABLE IF NOT EXISTS businesses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  owner_email TEXT NOT NULL UNIQUE,
  phone_number TEXT,                    -- the real business phone calls are forwarded to
  twilio_number TEXT UNIQUE,            -- the Twilio tracking number (E.164)
  whatsapp_group_id TEXT,
  whatsapp_numbers TEXT[] DEFAULT '{}',
  settings JSONB DEFAULT '{
    "recording_enabled": true,
    "transcription_enabled": true,
    "ai_summary_enabled": true,
    "whatsapp_alerts_enabled": true,
    "gdpr_consent_message": "This call may be recorded for quality purposes. Press 1 to consent or hang up to decline.",
    "language": "en",
    "timezone": "Europe/Bucharest",
    "auto_reply_missed": true,
    "auto_reply_message": "Sorry we missed your call! We will get back to you shortly."
  }'::jsonb,
  plan TEXT DEFAULT 'free' CHECK (plan IN ('free', 'starter', 'pro', 'enterprise')),
  free_calls_used INTEGER DEFAULT 0,
  free_calls_limit INTEGER DEFAULT 25,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Calls table (every call tracked)
CREATE TABLE IF NOT EXISTS calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID REFERENCES businesses(id) ON DELETE CASCADE,
  twilio_call_sid TEXT UNIQUE NOT NULL,
  caller_number TEXT NOT NULL,
  called_number TEXT NOT NULL,
  direction TEXT DEFAULT 'inbound' CHECK (direction IN ('inbound', 'outbound')),
  status TEXT DEFAULT 'ringing' CHECK (status IN ('ringing', 'in-progress', 'completed', 'missed', 'busy', 'no-answer', 'failed', 'canceled')),
  duration INTEGER DEFAULT 0,          -- seconds
  recording_url TEXT,
  recording_sid TEXT,
  recording_duration INTEGER DEFAULT 0,
  is_voicemail BOOLEAN DEFAULT false,
  transcription TEXT,
  summary TEXT,
  sentiment TEXT CHECK (sentiment IN ('positive', 'negative', 'neutral')),
  key_topics TEXT[] DEFAULT '{}',
  action_items TEXT[] DEFAULT '{}',
  caller_name TEXT,
  is_repeat_caller BOOLEAN DEFAULT false,
  previous_call_count INTEGER DEFAULT 0,
  gdpr_consent BOOLEAN DEFAULT false,
  over_free_limit BOOLEAN DEFAULT false,
  cost_recording DECIMAL(10,6) DEFAULT 0,
  cost_transcription DECIMAL(10,6) DEFAULT 0,
  cost_summary DECIMAL(10,6) DEFAULT 0,
  cost_total DECIMAL(10,6) DEFAULT 0,
  usage_counted BOOLEAN DEFAULT false, -- free-tier counter incremented once per call
  whatsapp_alert_sent BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Usage tracking table (monthly aggregates, recomputed from calls)
CREATE TABLE IF NOT EXISTS usage (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID REFERENCES businesses(id) ON DELETE CASCADE,
  month TEXT NOT NULL,                  -- '2026-12'
  total_calls INTEGER DEFAULT 0,
  total_minutes INTEGER DEFAULT 0,
  total_recordings INTEGER DEFAULT 0,
  total_transcriptions INTEGER DEFAULT 0,
  total_summaries INTEGER DEFAULT 0,
  total_missed INTEGER DEFAULT 0,
  total_cost DECIMAL(10,4) DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(business_id, month)
);

-- Caller contacts (for repeat detection & CRM-lite)
CREATE TABLE IF NOT EXISTS caller_contacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID REFERENCES businesses(id) ON DELETE CASCADE,
  phone_number TEXT NOT NULL,
  name TEXT,
  email TEXT,
  notes TEXT,
  tags TEXT[] DEFAULT '{}',
  total_calls INTEGER DEFAULT 1,
  last_call_at TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(business_id, phone_number)
);

-- Row Level Security (the frontend talks to Supabase directly with the user's JWT)
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE caller_contacts ENABLE ROW LEVEL SECURITY;

-- Owners can read their data. Writes to businesses are limited to safe columns via the API;
-- direct writes from the frontend are allowed on contacts only (CRM-lite editing).
DROP POLICY IF EXISTS "Users can view own business" ON businesses;
-- (select auth.jwt()) is evaluated once per query instead of once per row.
CREATE POLICY "Users can view own business" ON businesses
  FOR SELECT TO authenticated USING (owner_email = ((select auth.jwt()) ->> 'email'));

DROP POLICY IF EXISTS "Users can view own calls" ON calls;
CREATE POLICY "Users can view own calls" ON calls
  FOR SELECT TO authenticated USING (business_id IN (
    SELECT id FROM businesses WHERE owner_email = ((select auth.jwt()) ->> 'email')
  ));

DROP POLICY IF EXISTS "Users can view own usage" ON usage;
CREATE POLICY "Users can view own usage" ON usage
  FOR SELECT TO authenticated USING (business_id IN (
    SELECT id FROM businesses WHERE owner_email = ((select auth.jwt()) ->> 'email')
  ));

DROP POLICY IF EXISTS "Users can view own contacts" ON caller_contacts;
DROP POLICY IF EXISTS "Users can manage own contacts" ON caller_contacts;
CREATE POLICY "Users can manage own contacts" ON caller_contacts
  FOR ALL TO authenticated USING (business_id IN (
    SELECT id FROM businesses WHERE owner_email = ((select auth.jwt()) ->> 'email')
  ));

-- Indexes (business_id lookups are covered by idx_calls_business_created;
-- usage(business_id, month) is covered by its UNIQUE constraint)
CREATE INDEX IF NOT EXISTS idx_calls_business_created ON calls(business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_calls_caller_number ON calls(caller_number);
CREATE INDEX IF NOT EXISTS idx_calls_status ON calls(status);

-- Updated_at trigger
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public;

DROP TRIGGER IF EXISTS update_businesses_updated_at ON businesses;
CREATE TRIGGER update_businesses_updated_at BEFORE UPDATE ON businesses
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS update_calls_updated_at ON calls;
CREATE TRIGGER update_calls_updated_at BEFORE UPDATE ON calls
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS update_caller_contacts_updated_at ON caller_contacts;
CREATE TRIGGER update_caller_contacts_updated_at BEFORE UPDATE ON caller_contacts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- Atomic repeat-caller upsert. Returns the contact row as it was BEFORE this call
-- (total_calls = number of previous calls; 0 for a new caller).
CREATE OR REPLACE FUNCTION register_caller(p_business_id UUID, p_phone TEXT)
RETURNS TABLE (previous_calls INTEGER, contact_name TEXT, contact_tags TEXT[], contact_notes TEXT)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO caller_contacts (business_id, phone_number, total_calls, last_call_at)
  VALUES (p_business_id, p_phone, 1, NOW())
  ON CONFLICT (business_id, phone_number)
  DO UPDATE SET total_calls = caller_contacts.total_calls + 1, last_call_at = NOW()
  RETURNING total_calls - 1, name, tags, notes;
$$;

-- Atomic free-tier counter: increments once per call.
CREATE OR REPLACE FUNCTION count_call_usage(p_call_id UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_business UUID;
BEGIN
  UPDATE calls SET usage_counted = true
  WHERE id = p_call_id AND usage_counted = false
  RETURNING business_id INTO v_business;

  IF v_business IS NOT NULL THEN
    UPDATE businesses SET free_calls_used = free_calls_used + 1
    WHERE id = v_business AND plan = 'free';
  END IF;
END;
$$;

-- Only the backend (service role) may call these.
REVOKE EXECUTE ON FUNCTION register_caller(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION count_call_usage(UUID) FROM PUBLIC, anon, authenticated;

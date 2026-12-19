const { createClient } = require('@supabase/supabase-js');

const authOptions = { auth: { persistSession: false, autoRefreshToken: false } };

// Service-role client: bypasses RLS. Server-side only, never expose this key.
const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  authOptions
);

const supabasePublic = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY,
  authOptions
);

module.exports = { supabaseAdmin, supabasePublic };

// Dashboard API auth. The frontend sends the Supabase session token:
//   Authorization: Bearer <supabase access_token>
// We verify it with Supabase and only allow access to the caller's own business.
// (The API uses the service-role key, which bypasses RLS, so these checks are what
//  stop one customer from reading another's calls.)
const { supabaseAdmin } = require('../config/supabase');
const { HttpError } = require('../utils/errors');

async function requireAuth(req, res, next) {
  try {
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) throw new HttpError(401, 'Missing bearer token');

    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data?.user?.email) throw new HttpError(401, 'Invalid or expired token');

    req.user = { id: data.user.id, email: data.user.email.toLowerCase() };
    next();
  } catch (err) {
    next(err);
  }
}

// Loads the business identified by req.params.businessId or req.query.business_id
// and checks that the authenticated user owns it. Sets req.business.
async function requireBusinessAccess(req, res, next) {
  try {
    const businessId = req.params.businessId || req.query.business_id;
    if (!businessId) throw new HttpError(400, 'business_id required');

    const business = await getOwnedBusiness(req.user.email, businessId);
    req.business = business;
    next();
  } catch (err) {
    next(err);
  }
}

async function getOwnedBusiness(email, businessId) {
  const { data: business, error } = await supabaseAdmin
    .from('businesses')
    .select('*')
    .eq('id', businessId)
    .maybeSingle();

  // Invalid UUIDs surface as a Postgres error; treat as not found.
  if (error || !business || business.owner_email.toLowerCase() !== email) {
    throw new HttpError(404, 'Business not found');
  }
  return business;
}

module.exports = { requireAuth, requireBusinessAccess, getOwnedBusiness };

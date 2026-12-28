const crypto = require('node:crypto');
const prisma = require('./db');

const COOKIE_NAME = 'deutschmate_session';
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 30);
const hashToken = token => crypto.createHash('sha256').update(token).digest('hex');
function cookieOptions(maxAgeSeconds) {
  const parts = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
  if (process.env.NODE_ENV === 'production') parts.push('Secure');
  return parts.join('; ');
}
function readCookie(req) {
  const cookie = req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(`${COOKIE_NAME}=`));
  if (!cookie) return null;
  try { return decodeURIComponent(cookie.slice(COOKIE_NAME.length + 1)); } catch { return null; }
}
async function createSession(userId, res) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400000);
  await prisma.session.create({ data: { tokenHash: hashToken(token), userId, expiresAt } });
  res.setHeader('Set-Cookie', cookieOptions(SESSION_DAYS * 86400).replace(`${COOKIE_NAME}=`, `${COOKIE_NAME}=${encodeURIComponent(token)}`));
}
function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', cookieOptions(0).replace(`${COOKIE_NAME}=`, `${COOKIE_NAME}=`));
}
async function optionalAuth(req, res, next) {
  try {
    const token = readCookie(req);
    if (token) {
      const session = await prisma.session.findUnique({
        where: { tokenHash: hashToken(token) },
        include: { user: { select: { id: true, name: true, email: true, preferredLanguage: true, dailyGoal: true } } }
      });
      if (session && session.expiresAt > new Date()) {
        req.user = session.user;
        req.sessionId = session.id;
      } else if (session) {
        await prisma.session.delete({ where: { id: session.id } });
        clearSessionCookie(res);
      }
    }
    next();
  } catch (error) { next(error); }
}
function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required. Please sign in to save your learning progress.' });
  next();
}
function sameOrigin(req, res, next) {
  const origin = req.get('origin');
  if (origin) {
    try {
      if (new URL(origin).host !== req.get('host')) return res.status(403).json({ error: 'Cross-origin request rejected.' });
    } catch { return res.status(403).json({ error: 'Invalid request origin.' }); }
  }
  next();
}
module.exports = { COOKIE_NAME, hashToken, createSession, clearSessionCookie, optionalAuth, requireAuth, sameOrigin, readCookie };

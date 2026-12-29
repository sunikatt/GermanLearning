require('dotenv').config();
const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const bcrypt = require('bcryptjs');
const prisma = require('./db');
const { createSession, clearSessionCookie, optionalAuth, requireAuth, sameOrigin, hashToken, readCookie } = require('./auth');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false, referrerPolicy: { policy: 'no-referrer' } }));
app.use(express.json({ limit: '32kb', strict: true }));
app.use(optionalAuth);
app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, limit: 15, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many authentication attempts. Try again in a few minutes.' } }));
app.use('/api/tutor', rateLimit({ windowMs: 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Conversation rate limit reached. Please wait a moment.' } }));

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const validationError = result => ({ error: 'Invalid request data.', details: result.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) });
const userView = user => ({ id: user.id, name: user.name, email: user.email, preferredLanguage: user.preferredLanguage, dailyGoal: user.dailyGoal });
const publicLesson = (lesson, completed = false, courseLevel = lesson.module?.course?.level, bookmarked = !!lesson.bookmarks?.length) => ({
  bookmarked,
  id: lesson.id, slug: lesson.slug, level: courseLevel, title: lesson.title,
  unit: lesson.unit, icon: lesson.icon, description: lesson.description, minutes: lesson.minutes,
  explanation: lesson.explanation, examples: lesson.examples, words: lesson.vocabulary,
  question: lesson.exercisePrompt, answers: lesson.exerciseOptions, completed
});
const cleanTranscript = value => value.toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
const answerIndexSchema = z.union([
  z.number().int().nonnegative(),
  z.string().regex(/^\d+$/).transform(Number)
]).pipe(z.number().int().nonnegative());

app.get('/api/health', asyncRoute(async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;
  res.json({ status: 'ok', database: 'connected' });
}));

app.get('/api/auth/me', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ user: req.user ? userView(req.user) : null });
});

const registerSchema = z.object({ name: z.string().trim().min(2).max(80), email: z.string().trim().email().max(254), password: z.string().min(10).max(128) });
app.post('/api/auth/register', sameOrigin, asyncRoute(async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  const email = parsed.data.email.toLowerCase();
  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (existing) return res.status(409).json({ error: 'An account with this email already exists.' });
  const rounds = Math.max(10, Math.min(14, Number(process.env.BCRYPT_ROUNDS || 12)));
  const user = await prisma.user.create({ data: { name: parsed.data.name, email, passwordHash: await bcrypt.hash(parsed.data.password, rounds) } });
  await createSession(user.id, res);
  res.status(201).json({ user: userView(user) });
}));

app.post('/api/auth/login', sameOrigin, asyncRoute(async (req, res) => {
  const parsed = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(128) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  const user = await prisma.user.findUnique({ where: { email: parsed.data.email.toLowerCase() } });
  if (!user || !(await bcrypt.compare(parsed.data.password, user.passwordHash))) return res.status(401).json({ error: 'Email or password is incorrect.' });
  await createSession(user.id, res);
  res.json({ user: userView(user) });
}));

app.post('/api/auth/password-reset', sameOrigin, asyncRoute(async (req, res) => {
  const parsed = z.object({ email: z.string().trim().email().max(254) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  if (process.env.NODE_ENV === 'production' && (!process.env.RESEND_API_KEY || !process.env.PASSWORD_RESET_FROM || !process.env.APP_BASE_URL)) {
    return res.status(503).json({ error: 'Password reset email is not configured. Contact the site administrator.' });
  }
  const email = parsed.data.email.toLowerCase();
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true, name: true } });
  if (user) {
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    await prisma.passwordResetToken.deleteMany({ where: { userId: user.id } });
    await prisma.passwordResetToken.create({ data: { tokenHash, userId: user.id, expiresAt } });
    const baseUrl = (process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const resetUrl = `${baseUrl}/?resetPassword=${encodeURIComponent(token)}#dashboard`;
    try {
      if (process.env.RESEND_API_KEY) {
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: process.env.PASSWORD_RESET_FROM || 'DeutschMate <onboarding@resend.dev>',
            to: [user.email],
            subject: 'Reset your DeutschMate password',
            text: `Hello ${user.name},\n\nUse this one-time link to reset your DeutschMate password within one hour:\n${resetUrl}\n\nIf you did not request this, you can ignore this email.`,
            html: `<p>Hello,</p><p>Use this one-time link to reset your DeutschMate password within one hour:</p><p><a href="${resetUrl}">Reset my password</a></p><p>If you did not request this, you can ignore this email.</p>`
          })
        });
        if (!response.ok) throw new Error(`Email provider returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
      } else if (process.env.NODE_ENV !== 'production') {
        console.info(`Development password reset link for ${email}: ${resetUrl}`);
      }
    } catch (error) {
      await prisma.passwordResetToken.deleteMany({ where: { tokenHash } });
      console.error('Password reset email delivery failed:', error.message);
    }
  }
  const developmentHint = !process.env.RESEND_API_KEY && process.env.NODE_ENV !== 'production' ? ' In local development, check the server terminal for the reset link.' : '';
  res.json({ message: `If an account exists for that email, reset instructions will be sent. Check your inbox shortly.${developmentHint}` });
}));

app.post('/api/auth/password-reset/confirm', sameOrigin, asyncRoute(async (req, res) => {
  const parsed = z.object({ token: z.string().min(32).max(128), password: z.string().min(10).max(128) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  const tokenHash = hashToken(parsed.data.token);
  const reset = await prisma.passwordResetToken.findUnique({ where: { tokenHash }, select: { id: true, userId: true, expiresAt: true, usedAt: true } });
  if (!reset || reset.usedAt || reset.expiresAt <= new Date()) return res.status(400).json({ error: 'This password reset link is invalid or expired. Request a new one.' });
  const passwordHash = await bcrypt.hash(parsed.data.password, Math.max(10, Math.min(14, Number(process.env.BCRYPT_ROUNDS || 12))));
  const now = new Date();
  const updated = await prisma.$transaction(async tx => {
    const claimed = await tx.passwordResetToken.updateMany({ where: { id: reset.id, usedAt: null, expiresAt: { gt: now } }, data: { usedAt: now } });
    if (!claimed.count) return false;
    await tx.user.update({ where: { id: reset.userId }, data: { passwordHash } });
    await tx.session.deleteMany({ where: { userId: reset.userId } });
    await tx.passwordResetToken.deleteMany({ where: { userId: reset.userId, id: { not: reset.id } } });
    return true;
  });
  if (!updated) return res.status(400).json({ error: 'This password reset link is invalid or expired. Request a new one.' });
  res.json({ message: 'Password updated. Please sign in with your new password.' });
}));

app.patch('/api/auth/profile', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  const parsed = z.object({ name: z.string().trim().min(2).max(80).optional(), dailyGoal: z.number().int().min(5).max(180).optional(), preferredLanguage: z.enum(['en', 'te']).optional() }).refine(v => Object.keys(v).length > 0).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  const user = await prisma.user.update({ where: { id: req.user.id }, data: parsed.data });
  res.json({ user: userView(user) });
}));

app.post('/api/auth/logout', sameOrigin, asyncRoute(async (req, res) => {
  const token = readCookie(req);
  if (token) await prisma.session.deleteMany({ where: { tokenHash: hashToken(token) } });
  clearSessionCookie(res);
  res.json({ ok: true });
}));

app.get('/api/courses', asyncRoute(async (req, res) => {
  const courses = await prisma.course.findMany({
    orderBy: { level: 'asc' },
    include: { modules: { orderBy: { sortOrder: 'asc' }, include: { course: true, lessons: { orderBy: { sortOrder: 'asc' }, include: { progress: req.user ? { where: { userId: req.user.id }, select: { id: true } } : false, bookmarks: req.user ? { where: { userId: req.user.id }, select: { id: true } } : false } } } } }
  });
  res.json({ courses: courses.map(c => ({ id: c.id, level: c.level, title: c.title, description: c.description, modules: c.modules.map(m => ({ id: m.id, title: m.title, lessons: m.lessons.map(l => publicLesson(l, !!l.progress?.length, c.level)) })) })) });
}));

app.get('/api/lessons', asyncRoute(async (req, res) => {
  const level = req.query.level;
  if (level && !['A1', 'A2', 'B1', 'B2'].includes(level)) return res.status(400).json({ error: 'Level must be A1, A2, B1, or B2.' });
  const lessons = await prisma.lesson.findMany({
    where: level ? { module: { course: { level } } } : undefined,
    include: { module: { include: { course: true } }, progress: req.user ? { where: { userId: req.user.id }, select: { id: true } } : false, bookmarks: req.user ? { where: { userId: req.user.id }, select: { id: true } } : false },
    orderBy: [{ module: { course: { level: 'asc' } } }, { sortOrder: 'asc' }]
  });
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ lessons: lessons.map(l => publicLesson(l, !!l.progress?.length)) });
}));

app.get('/api/lessons/:id', asyncRoute(async (req, res) => {
  const lesson = await prisma.lesson.findFirst({ where: { OR: [{ id: req.params.id }, { slug: req.params.id }] }, include: { module: { include: { course: true } }, progress: req.user ? { where: { userId: req.user.id }, select: { id: true } } : false, bookmarks: req.user ? { where: { userId: req.user.id }, select: { id: true } } : false } });
  if (!lesson) return res.status(404).json({ error: 'Lesson not found.' });
  res.json({ lesson: publicLesson(lesson, !!lesson.progress?.length) });
}));

app.put('/api/lessons/:id/bookmark', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  const parsed = z.object({ bookmarked: z.boolean() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  const lesson = await prisma.lesson.findFirst({ where: { OR: [{ id: req.params.id }, { slug: req.params.id }] }, select: { id: true } });
  if (!lesson) return res.status(404).json({ error: 'Lesson not found. Refresh the course list and try again.' });
  const where = { userId_lessonId: { userId: req.user.id, lessonId: lesson.id } };
  if (parsed.data.bookmarked) await prisma.lessonBookmark.upsert({ where, create: { userId: req.user.id, lessonId: lesson.id }, update: {} });
  else await prisma.lessonBookmark.deleteMany({ where: { userId: req.user.id, lessonId: lesson.id } });
  res.json({ bookmarked: parsed.data.bookmarked });
}));

app.get('/api/practice/exercises', asyncRoute(async (req, res) => {
  const level = String(req.query.level || 'A1');
  const skill = req.query.skill ? String(req.query.skill) : undefined;
  if (!['A1', 'A2', 'B1', 'B2'].includes(level) || (skill && !['Lesen', 'Hören', 'Schreiben', 'Sprechen', 'Grammatik'].includes(skill))) return res.status(400).json({ error: 'Choose a level from A1 to B2 and a valid practice skill.' });
  const exercises = await prisma.practiceExercise.findMany({ where: { level, ...(skill ? { skill } : {}) }, orderBy: { sortOrder: 'asc' }, select: { id: true, slug: true, level: true, skill: true, title: true, prompt: true, audioText: true, options: true, hint: true, sortOrder: true, answerText: true } });
  res.json({ exercises: exercises.map(({ answerText, ...exercise }) => ({ ...exercise, isJumble: !!answerText })) });
}));

app.post('/api/practice/exercises/:slug/attempt', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  const exercise = await prisma.practiceExercise.findUnique({ where: { slug: req.params.slug } });
  if (!exercise) return res.status(404).json({ error: 'Practice exercise not found.' });
  if (exercise.skill === 'Grammatik' && exercise.answerText) {
    const parsed = z.object({ text: z.string().trim().min(3).max(1000) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json(validationError(parsed));
    const normalizeSentence = text => text.normalize('NFC').toLocaleLowerCase('de-DE').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).join(' ');
    const isCorrect = normalizeSentence(parsed.data.text) === normalizeSentence(exercise.answerText);
    await prisma.$transaction([
      prisma.practiceAttempt.create({ data: { userId: req.user.id, exerciseId: exercise.id, isCorrect } }),
      prisma.quizAttempt.create({ data: { userId: req.user.id, skill: 'grammar', isCorrect } }),
      prisma.studySession.create({ data: { userId: req.user.id, activity: 'grammar-jumble', durationMinutes: 1 } })
    ]);
    return res.json({ isCorrect, correctText: exercise.answerText, explanation: exercise.rationale });
  }
  if (exercise.correctAnswer === null) {
    const parsed = z.object({ text: z.string().trim().min(5).max(1000) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json(validationError(parsed));
    await prisma.practiceAttempt.create({ data: { userId: req.user.id, exerciseId: exercise.id } });
    await prisma.studySession.create({ data: { userId: req.user.id, activity: 'writing-practice', durationMinutes: 2 } });
    return res.json({ selfReview: true, message: 'Response saved as an ungraded writing practice. Check that you answered every part, used capital letters for nouns, and placed the verb correctly. No automatic grammar score is claimed.' });
  }
  const parsed = z.object({ answerIndex: answerIndexSchema }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  if (!Array.isArray(exercise.options) || parsed.data.answerIndex >= exercise.options.length) return res.status(400).json({ error: 'Answer option is out of range.' });
  const isCorrect = parsed.data.answerIndex === exercise.correctAnswer;
  await prisma.$transaction([
    prisma.practiceAttempt.create({ data: { userId: req.user.id, exerciseId: exercise.id, answerIndex: parsed.data.answerIndex, isCorrect } }),
    prisma.quizAttempt.create({ data: { userId: req.user.id, skill: exercise.skill, isCorrect } }),
    prisma.studySession.create({ data: { userId: req.user.id, activity: 'exam-practice', durationMinutes: 1 } })
  ]);
  res.json({ isCorrect, correctAnswer: exercise.correctAnswer, correctText: exercise.options[exercise.correctAnswer], explanation: exercise.rationale });
}));

app.post('/api/lessons/:id/quiz', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  const parsed = z.object({ answerIndex: answerIndexSchema }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  const lesson = await prisma.lesson.findFirst({ where: { OR: [{ id: req.params.id }, { slug: req.params.id }] }, include: { module: { include: { course: true } } } });
  if (!lesson) return res.status(404).json({ error: 'Lesson not found. Refresh the course list and try again.' });
  if (parsed.data.answerIndex >= lesson.exerciseOptions.length) return res.status(400).json({ error: 'Answer option is out of range.' });
  const isCorrect = parsed.data.answerIndex === lesson.correctAnswer;
  await prisma.$transaction([
    prisma.quizAttempt.create({ data: { userId: req.user.id, lessonId: lesson.id, skill: 'grammar', isCorrect } }),
    prisma.studySession.create({ data: { userId: req.user.id, activity: 'lesson-quiz', durationMinutes: 1 } })
  ]);
  res.json({ isCorrect, correctAnswer: lesson.correctAnswer, correctText: lesson.exerciseOptions[lesson.correctAnswer], explanation: lesson.rationale });
}));

app.post('/api/lessons/:id/complete', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  const lesson = await prisma.lesson.findFirst({ where: { OR: [{ id: req.params.id }, { slug: req.params.id }] }, select: { id: true, minutes: true } });
  if (!lesson) return res.status(404).json({ error: 'Lesson not found. Refresh the course list and try again.' });
  const previous = await prisma.lessonProgress.findUnique({ where: { userId_lessonId: { userId: req.user.id, lessonId: lesson.id } } });
  if (!previous) {
    await prisma.$transaction([
      prisma.lessonProgress.create({ data: { userId: req.user.id, lessonId: lesson.id } }),
      prisma.studySession.create({ data: { userId: req.user.id, activity: 'lesson-complete', durationMinutes: lesson.minutes } })
    ]);
  }
  res.json({ completed: true, alreadyCompleted: !!previous });
}));

app.get('/api/vocabulary', asyncRoute(async (req, res) => {
  const search = String(req.query.search || '').trim().slice(0, 80);
  const category = String(req.query.category || '').trim().slice(0, 80);
  const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 100));
  const words = await prisma.vocabulary.findMany({
    where: { ...(search ? { OR: [{ german: { contains: search, mode: 'insensitive' } }, { english: { contains: search, mode: 'insensitive' } }] } : {}), ...(category && category !== 'all' ? { category } : {}) },
    orderBy: [{ category: 'asc' }, { german: 'asc' }], take: limit,
    include: { progress: req.user ? { where: { userId: req.user.id } } : false, favorites: req.user ? { where: { userId: req.user.id }, select: { id: true } } : false }
  });
  res.json({ vocabulary: words.map(w => ({ id: w.id, german: w.german, english: w.english, pronunciation: w.pronunciation, category: w.category, exampleGerman: w.exampleGerman, exampleEnglish: w.exampleEnglish, gender: w.gender, plural: w.plural, favorite: !!w.favorites?.length, progress: w.progress?.[0] ? { dueAt: w.progress[0].dueAt, mastery: w.progress[0].mastery, repetitions: w.progress[0].repetitions } : null })) });
}));

app.post('/api/vocabulary/:id/review', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  const parsed = z.object({ rating: z.number().int().min(0).max(5) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  const word = await prisma.vocabulary.findUnique({ where: { id: req.params.id }, select: { id: true } });
  if (!word) return res.status(404).json({ error: 'Vocabulary item not found.' });
  const key = { userId_vocabularyId: { userId: req.user.id, vocabularyId: word.id } };
  const old = await prisma.vocabularyProgress.findUnique({ where: key });
  const rating = parsed.data.rating;
  const easeFactor = Math.max(1.3, (old?.easeFactor ?? 2.5) + 0.1 - (5 - rating) * (0.08 + (5 - rating) * 0.02));
  const repetitions = rating < 3 ? 0 : (old?.repetitions ?? 0) + 1;
  const intervalDays = rating < 3 ? 1 : repetitions === 1 ? 1 : repetitions === 2 ? 6 : Math.max(1, Math.round((old?.intervalDays ?? 1) * easeFactor));
  const dueAt = new Date(Date.now() + intervalDays * 86400000);
  const progress = await prisma.vocabularyProgress.upsert({ where: key, create: { ...key.userId_vocabularyId, userId: req.user.id, vocabularyId: word.id, repetitions, intervalDays, easeFactor, dueAt, lastReviewed: new Date(), mastery: rating < 3 ? 0.2 : Math.min(1, (old?.mastery ?? 0) + 0.2) }, update: { repetitions, intervalDays, easeFactor, dueAt, lastReviewed: new Date(), mastery: rating < 3 ? Math.max(0, (old?.mastery ?? 0) - 0.1) : Math.min(1, (old?.mastery ?? 0) + 0.2) } });
  await prisma.studySession.create({ data: { userId: req.user.id, activity: 'vocabulary-review', durationMinutes: 1 } });
  res.json({ progress });
}));

app.put('/api/vocabulary/:id/favorite', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  const parsed = z.object({ favorite: z.boolean() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  const word = await prisma.vocabulary.findUnique({ where: { id: req.params.id }, select: { id: true } });
  if (!word) return res.status(404).json({ error: 'Vocabulary item not found.' });
  const where = { userId_vocabularyId: { userId: req.user.id, vocabularyId: word.id } };
  if (parsed.data.favorite) await prisma.favorite.upsert({ where, create: { userId: req.user.id, vocabularyId: word.id }, update: {} });
  else await prisma.favorite.deleteMany({ where: { userId: req.user.id, vocabularyId: word.id } });
  res.json({ favorite: parsed.data.favorite });
}));

app.post('/api/speaking/transcription', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  const parsed = z.object({ exerciseSlug: z.string().trim().max(120).optional(), expectedText: z.string().trim().min(1).max(500).optional(), transcript: z.string().trim().min(1).max(500) }).refine(v => !!v.exerciseSlug || !!v.expectedText).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  let expectedText = parsed.data.expectedText;
  if (parsed.data.exerciseSlug) {
    const exercise = await prisma.practiceExercise.findUnique({ where: { slug: parsed.data.exerciseSlug }, select: { skill: true, audioText: true } });
    if (!exercise || exercise.skill !== 'Sprechen' || !exercise.audioText) return res.status(404).json({ error: 'Speaking exercise not found.' });
    expectedText = exercise.audioText;
  }
  const expected = cleanTranscript(expectedText);
  const spoken = new Set(cleanTranscript(parsed.data.transcript));
  const missingWords = [...new Set(expected.filter(word => !spoken.has(word)))];
  const practice = await prisma.speakingPractice.create({ data: { userId: req.user.id, expectedText, transcript: parsed.data.transcript, missingWords } });
  await prisma.studySession.create({ data: { userId: req.user.id, activity: 'speaking-practice', durationMinutes: 1 } });
  res.json({ id: practice.id, transcript: practice.transcript, missingWords, wordsMatched: missingWords.length === 0, disclaimer: 'Speech-to-text word matching is not pronunciation or accent scoring.' });
}));

app.get('/api/speaking/history', requireAuth, asyncRoute(async (req, res) => {
  const history = await prisma.speakingPractice.findMany({ where: { userId: req.user.id }, orderBy: { createdAt: 'desc' }, take: 30, select: { id: true, expectedText: true, transcript: true, missingWords: true, createdAt: true } });
  res.json({ history });
}));

app.post('/api/study-sessions', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  const parsed = z.object({ activity: z.string().trim().min(2).max(40), durationMinutes: z.number().int().min(1).max(120) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  const session = await prisma.studySession.create({ data: { userId: req.user.id, ...parsed.data } });
  res.status(201).json({ id: session.id });
}));

function utcDay(date) { return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())).toISOString().slice(0, 10); }
app.get('/api/progress/dashboard', requireAuth, asyncRoute(async (req, res) => {
  const userId = req.user.id;
  const now = new Date();
  const weekStart = new Date(now.getTime() - 7 * 86400000);
  const [courses, completions, vocabularyLearned, quizTotal, quizCorrect, weeklySessions, todaySessions, studyDates, speakingCount, lessonCount, vocabularyCount, groupedAttempts] = await Promise.all([
    prisma.course.findMany({
      orderBy: { level: 'asc' },
      include: { modules: { include: { lessons: { select: { id: true, title: true } } } } }
    }),
    prisma.lessonProgress.findMany({ where: { userId }, select: { lessonId: true, completedAt: true } }),
    prisma.vocabularyProgress.count({ where: { userId, mastery: { gte: 0.4 } } }),
    prisma.quizAttempt.count({ where: { userId } }),
    prisma.quizAttempt.count({ where: { userId, isCorrect: true } }),
    prisma.studySession.aggregate({ where: { userId, createdAt: { gte: weekStart } }, _sum: { durationMinutes: true } }),
    prisma.studySession.aggregate({ where: { userId, createdAt: { gte: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) } }, _sum: { durationMinutes: true } }),
    prisma.studySession.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, distinct: ['createdAt'], select: { createdAt: true }, take: 400 }),
    prisma.speakingPractice.count({ where: { userId } }),
    prisma.lesson.count(),
    prisma.vocabulary.count(),
    prisma.quizAttempt.groupBy({ by: ['skill', 'isCorrect'], where: { userId }, _count: { _all: true } })
  ]);
  const completeSet = new Set(completions.map(c => c.lessonId));
  const courseProgress = courses.map(course => {
    const lessons = course.modules.flatMap(m => m.lessons);
    const completed = lessons.filter(l => completeSet.has(l.id)).length;
    return { level: course.level, completed, total: lessons.length, percentage: lessons.length ? Math.round(completed / lessons.length * 100) : 0 };
  });
  const uniqueStudyDays = [...new Set(studyDates.map(x => utcDay(x.createdAt)))].sort().reverse();
  const today = utcDay(now);
  const yesterdayDate = new Date(now); yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
  const startDate = uniqueStudyDays[0] === today ? today : utcDay(yesterdayDate);
  let streak = 0;
  if (uniqueStudyDays.includes(startDate)) {
    const set = new Set(uniqueStudyDays);
    const cursor = new Date(`${startDate}T00:00:00Z`);
    while (set.has(utcDay(cursor))) { streak++; cursor.setUTCDate(cursor.getUTCDate() - 1); }
  }
  const levels = ['A1', 'A2', 'B1', 'B2'];
  let currentLevel = 'A1';
  for (let i = 0; i < levels.length - 1; i++) {
    if (courseProgress.find(x => x.level === levels[i])?.percentage === 100) currentLevel = levels[i + 1];
    else break;
  }
  if (levels.every(level => courseProgress.find(x => x.level === level)?.percentage === 100)) currentLevel = 'B2';
  const skillCounts = new Map();
  for (const row of groupedAttempts) {
    const entry = skillCounts.get(row.skill) || { total: 0, correct: 0 };
    entry.total += row._count._all;
    if (row.isCorrect) entry.correct += row._count._all;
    skillCounts.set(row.skill, entry);
  }
  const skillPerformance = [...skillCounts].map(([skill, count]) => ({ skill, ...count, accuracy: Math.round(count.correct / count.total * 100) })).sort((a, b) => a.accuracy - b.accuracy);
  const weakArea = skillPerformance.find(x => x.total >= 2) || null;
  const completedIds = completeSet;
  let upcoming = null;
  for (const course of courses) {
    const ordered = course.modules.sort((a,b)=>a.sortOrder-b.sortOrder).flatMap(m=>m.lessons);
    const next = ordered.find(l=>!completedIds.has(l.id));
    if (next) { upcoming = { id: next.id, title: next.title, level: course.level }; break; }
  }
  const xp = completions.length * 20 + quizCorrect * 5 + vocabularyLearned * 2;
  res.set('Cache-Control', 'no-store');
  res.json({ currentLevel, completedLessons: completions.length, totalLessons: lessonCount, vocabularyLearned, vocabularyTotal: vocabularyCount, streak, xp, quiz: { total: quizTotal, correct: quizCorrect, accuracy: quizTotal ? Math.round(quizCorrect / quizTotal * 100) : null }, weeklyStudyMinutes: weeklySessions._sum.durationMinutes || 0, dailyStudyMinutes: todaySessions._sum.durationMinutes || 0, speakingPractices: speakingCount, courseProgress, skillPerformance, weakArea, upcomingLesson: upcoming });
}));

const tutorInput = z.object({ level: z.enum(['A1', 'A2', 'B1', 'B2']).default('A1'), scenario: z.string().trim().max(80).default('everyday conversation'), showTranslations: z.boolean().default(true), messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(1200) })).max(16).default([]) });
app.post('/api/tutor/chat', requireAuth, sameOrigin, asyncRoute(async (req, res) => {
  const parsed = tutorInput.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(validationError(parsed));
  const apiKey = process.env.LLM_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'AI tutor is not configured. Add LLM_API_KEY on the server to enable it.' });
  const base = (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.min(60000, Math.max(5000, Number(process.env.LLM_TIMEOUT_MS || 20000))));
  try {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST', signal: controller.signal,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: process.env.LLM_MODEL || 'gpt-4o-mini', temperature: 0.4, max_tokens: 450, messages: [
        { role: 'system', content: `You are a patient German tutor for a learner from India preparing for university in Germany. Teach at strict CEFR ${parsed.data.level} level in the scenario: ${parsed.data.scenario}. Reply primarily in simple German. Briefly correct the learner's most important grammar mistake, explain the correction in simple English, then ask one short follow-up question and offer a suggested reply. ${parsed.data.showTranslations ? 'Include concise English translations.' : 'Do not include English translations unless needed to explain a correction.'} Never claim speech/accent evaluation. Keep replies short and encouraging.` },
        ...(parsed.data.messages.length ? parsed.data.messages.map(m => ({ role: m.role, content: m.content })) : [{ role: 'user', content: `Begin a friendly short ${parsed.data.level} German conversation for this scenario. Ask me one simple question in German and provide a brief English translation if enabled.` }])
      ] })
    });
    if (!response.ok) {
      const detail = await response.text();
      console.error('LLM provider returned', response.status, detail.slice(0, 300));
      return res.status(502).json({ error: 'The configured AI provider failed. Please try again later.' });
    }
    const data = await response.json();
    const reply = data.choices?.[0]?.message?.content;
    if (typeof reply !== 'string' || !reply.trim()) return res.status(502).json({ error: 'The configured AI provider returned an empty response.' });
    await prisma.studySession.create({ data: { userId: req.user.id, activity: 'ai-conversation', durationMinutes: 1 } });
    res.json({ reply: reply.trim(), model: process.env.LLM_MODEL || 'gpt-4o-mini' });
  } catch (error) {
    if (error.name === 'AbortError') return res.status(504).json({ error: 'The AI tutor took too long to respond. Please retry.' });
    throw error;
  } finally { clearTimeout(timeout); }
}));

app.use('/api', (_req, res) => res.status(404).json({ error: 'API endpoint not found.' }));
const webRoot = path.join(__dirname, '..');
app.get('/', (_req, res) => res.sendFile(path.join(webRoot, 'index.html')));
app.get('/styles.css', (_req, res) => res.sendFile(path.join(webRoot, 'styles.css')));
app.get('/app.js', (_req, res) => res.sendFile(path.join(webRoot, 'app.js')));
app.use((_req, res) => res.status(404).type('text/plain').send('Not found.'));
app.use((error, _req, res, _next) => {
  console.error(error);
  if (error instanceof SyntaxError && 'body' in error) return res.status(400).json({ error: 'Malformed JSON request.' });
  res.status(500).json({ error: 'An unexpected server error occurred.' });
});

module.exports = app;

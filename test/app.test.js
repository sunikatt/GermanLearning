const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const crypto = require('node:crypto');
const { hashToken } = require('../server/auth');
const { lessons, vocabulary } = require('../content-data');
const app = require('../server/app');
const prisma = require('../server/db');

test('seed content has structured A1-B2 lessons and curated vocabulary', () => {
  assert.equal(lessons.A1.length, 12);
  assert.equal(lessons.A2.length, 12);
  assert.ok(lessons.B1.length >= 8);
  assert.ok(lessons.B2.length >= 8);
  assert.ok(vocabulary.length >= 100);
  assert.ok(vocabulary.some(word => word.category === 'Grammar words'));
  assert.ok(vocabulary.some(word => word.de === 'ß'));
  assert.ok(lessons.B1.some(lesson => lesson.title.includes('Polite requests')));
  assert.ok(lessons.B2.some(lesson => lesson.title.includes('argument')));
  const grammarExercises = require('../prisma/practice-data').filter(exercise => exercise.skill === 'Grammatik');
  assert.equal(grammarExercises.length, 16);
  assert.equal(grammarExercises.filter(exercise => exercise.answerText).length, 8);
  assert.ok(grammarExercises.some(exercise => exercise.level === 'B1' && /Obwohl/.test(exercise.rationale)));
  assert.ok(grammarExercises.some(exercise => exercise.level === 'B2' && /dative/i.test(exercise.rationale)));
  for (const lesson of Object.values(lessons).flat()) {
    assert.ok(lesson.explanation);
    assert.ok(lesson.examples.length);
    assert.ok(lesson.answers.length >= 2);
    assert.ok(lesson.correct >= 0 && lesson.correct < lesson.answers.length);
  }
});

test('public frontend shell and unauthenticated API protections work', async () => {
  const page = await request(app).get('/');
  assert.equal(page.status, 200);
  assert.match(page.text, /DeutschMate/);
  assert.match(page.text, /data-level="B1"/);
  assert.match(page.text, /data-level="B2"/);
  assert.match(page.text, /data-practice="grammar"/);
  assert.match(page.text, /number-grid/);
  const clientApp = await request(app).get('/app.js');
  assert.match(clientApp.text, /Forgot your password/);
  const privateSeed = await request(app).get('/content-data.js');
  assert.equal(privateSeed.status, 404);
  const me = await request(app).get('/api/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.user, null);
  const privateRoute = await request(app).get('/api/progress/dashboard');
  assert.equal(privateRoute.status, 401);
  const lessonQuizRoute = await request(app).post('/api/lessons/not-a-real-id/quiz').send({ answerIndex: 0 });
  assert.equal(lessonQuizRoute.status, 401);
  const badRegistration = await request(app).post('/api/auth/register').send({ name: 'X', email: 'not-an-email', password: 'short' });
  assert.equal(badRegistration.status, 400);
  const missingAi = await request(app).post('/api/tutor/chat').send({ messages: [] });
  assert.equal(missingAi.status, 401);
});

test('database-backed account, course, quiz, progress, SRS, speech and logout flow', { skip: !process.env.DATABASE_URL }, async () => {
  const agent = request.agent(app);
  const email = `test-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;
  let userId;
  try {
    const registration = await agent.post('/api/auth/register').send({ name: 'Integration Learner', email, password: 'test-password-long-enough' });
    assert.equal(registration.status, 201);
    userId = registration.body.user.id;
    const profile = await agent.patch('/api/auth/profile').send({ dailyGoal: 30 });
    assert.equal(profile.status, 200);
    assert.equal(profile.body.user.dailyGoal, 30);
    assert.ok(registration.headers['set-cookie'][0].includes('HttpOnly'));

    const courses = await agent.get('/api/courses');
    assert.equal(courses.status, 200);
    assert.equal(courses.body.courses.length, 4);
    const lesson = courses.body.courses[0].modules.flatMap(m => m.lessons)[0];
    assert.ok(lesson.id);
    assert.equal(Object.hasOwn(lesson, 'correct'), false);

    const quiz = await agent.post(`/api/lessons/${lesson.slug}/quiz`).send({ answerIndex: '0' });
    assert.equal(quiz.status, 200);
    assert.equal(typeof quiz.body.isCorrect, 'boolean');
    assert.ok(quiz.body.correctText);

    const completion = await agent.post(`/api/lessons/${lesson.slug}/complete`).send({});
    assert.equal(completion.status, 200);
    assert.equal(completion.body.completed, true);
    const bookmark = await agent.put(`/api/lessons/${lesson.slug}/bookmark`).send({ bookmarked: true });
    assert.equal(bookmark.body.bookmarked, true);

    const dashboard = await agent.get('/api/progress/dashboard');
    assert.equal(dashboard.status, 200);
    assert.equal(dashboard.body.completedLessons, 1);
    assert.equal(dashboard.body.quiz.total, 1);
    assert.ok(dashboard.body.upcomingLesson.title);

    const words = await agent.get('/api/vocabulary');
    const coffee = words.body.vocabulary.find(w => w.german === 'der Kaffee');
    assert.ok(coffee);
    const favorite = await agent.put(`/api/vocabulary/${coffee.id}/favorite`).send({ favorite: true });
    assert.equal(favorite.body.favorite, true);
    const reviewed = await agent.post(`/api/vocabulary/${coffee.id}/review`).send({ rating: 4 });
    assert.equal(reviewed.status, 200);
    assert.ok(reviewed.body.progress.dueAt);

    const b1Exercises = await agent.get('/api/practice/exercises?level=B1');
    assert.equal(b1Exercises.status, 200);
    assert.equal(b1Exercises.body.exercises.length, 8);
    assert.ok(b1Exercises.body.exercises.some(exercise => exercise.skill === 'Grammatik'));
    const b2Exercises = await agent.get('/api/practice/exercises?level=B2');
    assert.equal(b2Exercises.status, 200);
    assert.equal(b2Exercises.body.exercises.length, 8);
    const grammar = await agent.get('/api/practice/exercises?level=B2&skill=Grammatik');
    assert.equal(grammar.status, 200);
    assert.equal(grammar.body.exercises.length, 4);
    assert.equal(Object.hasOwn(grammar.body.exercises[0], 'correctAnswer'), false);
    assert.equal(Object.hasOwn(grammar.body.exercises[0], 'answerText'), false);
    const correction = grammar.body.exercises.find(exercise => exercise.slug === 'b2-grammar-relative-pronoun');
    const correctionResult = await agent.post(`/api/practice/exercises/${correction.slug}/attempt`).send({ answerIndex: 0 });
    assert.equal(correctionResult.status, 200);
    assert.equal(correctionResult.body.isCorrect, true);
    assert.match(correctionResult.body.explanation, /dative/i);
    const jumble = grammar.body.exercises.find(exercise => exercise.slug === 'b2-jumble-subordinate-clause');
    assert.equal(jumble.isJumble, true);
    const jumbleResult = await agent.post(`/api/practice/exercises/${jumble.slug}/attempt`).send({ text: 'Sofern es nicht regnet, findet das Konzert draußen statt.' });
    assert.equal(jumbleResult.status, 200);
    assert.equal(jumbleResult.body.isCorrect, true);
    assert.match(jumbleResult.body.correctText, /Sofern es nicht regnet/);
    const incorrectJumble = await agent.post(`/api/practice/exercises/${jumble.slug}/attempt`).send({ text: 'Sofern es regnet nicht, findet das Konzert draußen statt.' });
    assert.equal(incorrectJumble.body.isCorrect, false);

    const exercises = await agent.get('/api/practice/exercises?level=A1&skill=H%C3%B6ren');
    assert.equal(exercises.status, 200);
    assert.ok(exercises.body.exercises.length);
    const exercise = exercises.body.exercises[0];
    assert.equal(Object.hasOwn(exercise, 'correctAnswer'), false);
    const attempt = await agent.post(`/api/practice/exercises/${exercise.slug}/attempt`).send({ answerIndex: 1 });
    assert.equal(attempt.status, 200);
    assert.equal(typeof attempt.body.isCorrect, 'boolean');
    const writing = await agent.get('/api/practice/exercises?level=A1&skill=Schreiben');
    const writingAttempt = await agent.post(`/api/practice/exercises/${writing.body.exercises[0].slug}/attempt`).send({ text: 'Hallo! Ich heiße Sunil und komme aus Indien.' });
    assert.equal(writingAttempt.status, 200);
    assert.equal(writingAttempt.body.selfReview, true);

    const speech = await agent.post('/api/speaking/transcription').send({ exerciseSlug: 'a1-speaking-introduction', transcript: 'Guten Tag Ich heiße Sunil und komme aus Indien' });
    assert.equal(speech.status, 200);
    assert.equal(typeof speech.body.wordsMatched, 'boolean');
    assert.match(speech.body.disclaimer, /not pronunciation/i);

    if (!process.env.LLM_API_KEY) {
      const tutor = await agent.post('/api/tutor/chat').send({ messages: [] });
      assert.equal(tutor.status, 503);
    }

    const logout = await agent.post('/api/auth/logout').send({});
    assert.equal(logout.status, 200);
    const afterLogout = await agent.get('/api/progress/dashboard');
    assert.equal(afterLogout.status, 401);

    const resetToken = crypto.randomBytes(32).toString('base64url');
    await prisma.passwordResetToken.create({ data: { userId, tokenHash: hashToken(resetToken), expiresAt: new Date(Date.now() + 60_000) } });
    const reset = await request(app).post('/api/auth/password-reset/confirm').send({ token: resetToken, password: 'a-new-test-password-long-enough' });
    assert.equal(reset.status, 200);
    const reused = await request(app).post('/api/auth/password-reset/confirm').send({ token: resetToken, password: 'another-new-test-password-long' });
    assert.equal(reused.status, 400);
    const newLogin = await request(app).post('/api/auth/login').send({ email, password: 'a-new-test-password-long-enough' });
    assert.equal(newLogin.status, 200);
  } finally {
    if (userId) await prisma.user.deleteMany({ where: { id: userId } });
  }
});

test.after(async () => { await prisma.$disconnect(); });

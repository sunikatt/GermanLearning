const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { lessons, vocabulary } = require('../content-data');
const app = require('../server/app');
const prisma = require('../server/db');

test('seed content has structured A1/A2 lessons and curated vocabulary', () => {
  assert.equal(lessons.A1.length, 12);
  assert.equal(lessons.A2.length, 12);
  assert.ok(vocabulary.length >= 100);
  assert.ok(vocabulary.some(word => word.category === 'Grammar words'));
  assert.ok(vocabulary.some(word => word.de === 'ß'));
  for (const lesson of [...lessons.A1, ...lessons.A2]) {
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
  const privateSeed = await request(app).get('/content-data.js');
  assert.equal(privateSeed.status, 404);
  const me = await request(app).get('/api/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.user, null);
  const privateRoute = await request(app).get('/api/progress/dashboard');
  assert.equal(privateRoute.status, 401);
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
    assert.equal(courses.body.courses.length, 2);
    const lesson = courses.body.courses[0].modules.flatMap(m => m.lessons)[0];
    assert.ok(lesson.id);
    assert.equal(Object.hasOwn(lesson, 'correct'), false);

    const quiz = await agent.post(`/api/lessons/${lesson.id}/quiz`).send({ answerIndex: '0' });
    assert.equal(quiz.status, 200);
    assert.equal(typeof quiz.body.isCorrect, 'boolean');
    assert.ok(quiz.body.correctText);

    const completion = await agent.post(`/api/lessons/${lesson.id}/complete`).send({});
    assert.equal(completion.status, 200);
    assert.equal(completion.body.completed, true);
    const bookmark = await agent.put(`/api/lessons/${lesson.id}/bookmark`).send({ bookmarked: true });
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
  } finally {
    if (userId) await prisma.user.deleteMany({ where: { id: userId } });
  }
});

test.after(async () => { await prisma.$disconnect(); });

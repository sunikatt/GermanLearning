const { PrismaClient } = require('@prisma/client');
const { lessons, vocabulary } = require('../content-data');
const practiceExercises = require('./practice-data');
const prisma = new PrismaClient();

const courseMeta = {
  A1: { title: 'German A1 · Beginner', description: 'Start from the basics: introductions, everyday German, pronunciation and core grammar.' },
  A2: { title: 'German A2 · Elementary', description: 'Build on A1 with past tenses, cases, practical conversations and exam-style activities.' },
  B1: { title: 'German B1 · Intermediate', description: 'Tell stories, connect ideas, explain opinions, and communicate independently.' },
  B2: { title: 'German B2 · Upper intermediate', description: 'Build nuanced arguments, write formally, and communicate confidently in study and work.' }
};
const slugify = value => value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

async function main() {
  for (const level of Object.keys(lessons)) {
    const course = await prisma.course.upsert({
      where: { level },
      update: courseMeta[level],
      create: { level, ...courseMeta[level] }
    });
    const groups = new Map();
    lessons[level].forEach((lesson, index) => {
      if (!groups.has(lesson.unit)) groups.set(lesson.unit, []);
      groups.get(lesson.unit).push({ lesson, index });
    });
    let moduleOrder = 0;
    for (const [unit, entries] of groups) {
      const module = await prisma.module.upsert({
        where: { courseId_title: { courseId: course.id, title: unit } },
        update: { sortOrder: moduleOrder },
        create: { courseId: course.id, title: unit, sortOrder: moduleOrder }
      });
      for (const { lesson, index } of entries) {
        const slug = `${level.toLowerCase()}-${String(index + 1).padStart(2, '0')}-${slugify(lesson.title)}`;
        await prisma.lesson.upsert({
          where: { slug },
          update: {
            moduleId: module.id, title: lesson.title, unit: lesson.unit, icon: lesson.icon,
            description: lesson.description, minutes: lesson.minutes, explanation: lesson.explanation,
            examples: lesson.examples, vocabulary: lesson.words, exercisePrompt: lesson.question,
            exerciseOptions: lesson.answers, correctAnswer: lesson.correct,
            rationale: lesson.explanation, sortOrder: index
          },
          create: {
            moduleId: module.id, slug, title: lesson.title, unit: lesson.unit, icon: lesson.icon,
            description: lesson.description, minutes: lesson.minutes, explanation: lesson.explanation,
            examples: lesson.examples, vocabulary: lesson.words, exercisePrompt: lesson.question,
            exerciseOptions: lesson.answers, correctAnswer: lesson.correct,
            rationale: lesson.explanation, sortOrder: index
          }
        });
      }
      moduleOrder++;
    }
  }
  for (const item of vocabulary) {
    await prisma.vocabulary.upsert({
      where: { german: item.de },
      update: {
        english: item.en, pronunciation: item.say, category: item.category,
        exampleGerman: item.example, exampleEnglish: item.translation,
        gender: item.gender || null, plural: item.plural && item.plural !== '—' ? item.plural : null
      },
      create: {
        german: item.de, english: item.en, pronunciation: item.say, category: item.category,
        exampleGerman: item.example, exampleEnglish: item.translation,
        gender: item.gender || null, plural: item.plural && item.plural !== '—' ? item.plural : null
      }
    });
  }
  for (const exercise of practiceExercises) {
    const { slug, ...data } = exercise;
    await prisma.practiceExercise.upsert({ where: { slug }, update: data, create: exercise });
  }
  console.log(`Seeded ${Object.entries(lessons).map(([level, items]) => `${items.length} ${level} lessons`).join(', ')}, ${vocabulary.length} curated vocabulary entries, and ${practiceExercises.length} skill exercises.`);
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());

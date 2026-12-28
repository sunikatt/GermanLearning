# DeutschMate

A responsive, no-build German A1–A2 learning MVP. Open `index.html` directly in a modern browser, or serve the folder with a local static server. This stage is plain HTML/CSS/JavaScript—not the requested Next.js, TypeScript, Tailwind, PostgreSQL/Prisma, or authenticated backend architecture.

## What works

- A1 and A2 learning paths with 24 lesson outlines, examples, and quick-check quizzes.
- Browser speech synthesis (`de-DE`) for phrases and vocabulary, with slow playback controls and a German-voice fallback message.
- Listening exercises, pronunciation tips, and optional browser speech recognition for speaking practice.
- A curated starter vocabulary of 50 entries with search, categories, examples, flashcards, favorites, and practiced-word tracking.
- Scenario-based conversation practice with suggested replies and optional English translations.
- Unofficial Goethe/CEFR-style exam preparation activities for Lesen, Hören, Schreiben, and Sprechen, including a timed mini mock and self-review guidance.
- Dashboard learning insights, daily 15/30/60-minute plans, lesson bookmarks, XP, goals, streaks, and dark mode.
- Local progress stored in `localStorage`.

## Browser notes

Speech synthesis needs a German voice installed on the device. Speech recognition (`SpeechRecognition` / `webkitSpeechRecognition`) is not available in every browser and may require HTTPS or localhost and microphone permission. The app explicitly treats recognition as word matching, not accent or pronunciation scoring.

The conversation partner is a set of guided scenarios, not a live AI service. The vocabulary and curriculum are a compact, curated starter set rather than the requested 2,000-word complete catalog. Optional Telugu explanations, account authentication, remote database sync, a full exam bank, and weak-area analytics are not implemented yet. Exam prompts are original and unofficial—not Goethe exam questions or a substitute for official exam preparation. No external AI or speech-assessment API is configured; credentials and a backend would be needed for those services. Progress is stored only in the current browser.

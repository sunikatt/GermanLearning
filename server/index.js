require('dotenv').config();
const app = require('./app');
const prisma = require('./db');
const port = Number(process.env.PORT || 3000);
const server = app.listen(port, () => console.log(`DeutschMate listening on http://localhost:${port}`));

async function shutdown(signal) {
  console.log(`${signal} received; closing server.`);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

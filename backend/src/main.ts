import { createApp } from './bootstrap';
import { listen } from './common/listen';

/** Local / long-running server. Vercel uses `api/index.ts` instead. */
async function bootstrap() {
  const app = await createApp();
  const port = process.env.PORT || 3000;
  await listen(app, port);
  console.log(`Fagot Systems API running on http://localhost:${port}/api (docs at /api/docs)`);

  // Desktop: the Electron shell starts this process with an IPC channel. When the shell closes it, or dies
  // for any reason, the channel drops, and this process closes cleanly instead of being left running.
  if (process.env.DESKTOP_MODE === '1' && typeof process.send === 'function') {
    process.send({ listening: true }); // the shell trusts this, not whoever answers on the port
    process.once('disconnect', () => {
      setTimeout(() => process.exit(0), 4000).unref();
      app.close().finally(() => process.exit(0));
    });
  }
}
bootstrap();

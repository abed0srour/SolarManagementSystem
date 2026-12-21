/**
 * Runs the built UI server (Next.js standalone `server.js`) as a child of the shell.
 * Same rule as the backend: when the shell's IPC channel drops (quit, crash, kill), this process exits, so a dead
 * shell never leaves a UI server holding the port. The server itself reads PORT and HOSTNAME from the environment.
 */
if (typeof process.send === 'function') process.once('disconnect', () => process.exit(0));

const server = process.env.DESKTOP_FRONTEND_SERVER;
if (!server) {
  console.error('DESKTOP_FRONTEND_SERVER is not set');
  process.exit(2);
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
require(server);

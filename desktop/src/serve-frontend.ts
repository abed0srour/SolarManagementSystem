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
// Tell the shell when OUR server is listening, so it never takes another program's answer for ours.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const http = require('http') as typeof import('http');
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (this: import('http').Server, ...args: unknown[]) {
  this.once('listening', () => process.send?.({ listening: true }));
  return (listen as (...a: unknown[]) => import('http').Server).apply(this, args);
} as typeof listen;
// eslint-disable-next-line @typescript-eslint/no-require-imports
require(server);

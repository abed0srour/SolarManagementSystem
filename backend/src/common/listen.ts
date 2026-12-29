import { isDesktop } from './runtime';

/**
 * The desktop app's server is only ever called by the app on the same PC, so it
 * does not listen to the network: there, anyone on the same Wi-Fi could try
 * passwords against the offline sign-in or fetch uploaded files. Everywhere else
 * (local development, containers) it has to be reachable from outside.
 */
export function listen(
  app: { listen(port: number | string, host?: string): Promise<unknown> },
  port: number | string,
): Promise<unknown> {
  return isDesktop() ? app.listen(port, '127.0.0.1') : app.listen(port);
}

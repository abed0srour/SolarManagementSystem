import { NotFoundException } from '@nestjs/common';
import { SyncController } from './sync.controller';

/** The Electron shell asks for the unsent count with a per-launch secret and no user token. */
describe('GET /sync/pending (desktop control channel)', () => {
  const sync = { status: jest.fn(async () => ({ pending: 4 })) };
  const ctl = () => new SyncController(sync as never);
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('answers the shell that knows the secret', async () => {
    process.env.DESKTOP_MODE = '1';
    process.env.DESKTOP_CONTROL_TOKEN = 'abc123';
    await expect(ctl().pending('abc123')).resolves.toEqual({ pending: 4 });
  });

  it.each([[undefined], [''], ['abc12'], ['abc1234'], ['xxxxxx']])('looks like a missing page for a wrong or absent secret (%p)', async (given) => {
    process.env.DESKTOP_MODE = '1';
    process.env.DESKTOP_CONTROL_TOKEN = 'abc123';
    await expect(ctl().pending(given as string | undefined)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('is closed when no secret is configured, even for an empty header', async () => {
    process.env.DESKTOP_MODE = '1';
    delete process.env.DESKTOP_CONTROL_TOKEN;
    await expect(ctl().pending('')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('is closed outside desktop mode (the website)', async () => {
    delete process.env.DESKTOP_MODE;
    process.env.DESKTOP_CONTROL_TOKEN = 'abc123';
    await expect(ctl().pending('abc123')).rejects.toBeInstanceOf(NotFoundException);
  });
});

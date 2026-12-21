import { afterEach, describe, expect, it } from 'vitest';
import { access } from 'node:fs/promises';
import { main } from './cli.js';

afterEach(() => {
  process.exitCode = 0;
});

describe('CLI usage', () => {
  it('prints usage and exits 2 before creating a run for help or an unknown command', async () => {
    const oldError = console.error;
    const messages: string[] = [];
    console.error = (message?: unknown) => messages.push(String(message));
    try {
      for (const command of ['--help', 'nonsense']) {
        process.exitCode = 0;
        await main([command, '--runs-dir', `/tmp/brickguard-cli-${command}`]);
        expect(process.exitCode).toBe(2);
      }
      expect(messages).toHaveLength(2);
      expect(messages[0]).toContain('Usage:');
    } finally {
      console.error = oldError;
    }
  });
});

it('keeps imports free of filesystem side effects', async () => {
  await expect(access('/tmp/brickguard-cli-nonsense')).rejects.toThrow();
});

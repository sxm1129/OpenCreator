import { describe, expect, it } from 'vitest';
import { redactText, redactValue } from '../src/main/redaction.js';

describe('desktop redaction', () => {
  it('redacts sensitive object keys and common credential formats', () => {
    const secrets = [
      'ocllm_desktop_secret_1234',
      'AIzaSyDesktopFakeKey123456',
      'AKIA9876543210ABCDEF',
      'ghp_abcdefghijklmnopqrstuvwxyz12',
      'github_pat_1234567890abcdefghij12',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhYmMifQ.sigvalue1234',
      'volc-semicolon-token',
      'standalone-bearer-token',
      'x-api-key-val',
      'cookie-val',
      'my-api-key',
      'my-access-key',
      'my-private-key',
      'my-credential',
      'my-session'
    ];
    const output = redactText([
      `gateway ${secrets[0]}`,
      secrets[1],
      secrets[2],
      secrets[3],
      secrets[4],
      secrets[5],
      `Authorization: Bearer;${secrets[6]}`,
      `Bearer ${secrets[7]}`,
      `x-api-key: ${secrets[8]}`,
      `Set-Cookie: sid=${secrets[9]}`
    ].join('\n'));
    for (const secret of secrets.slice(0, 10)) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain('[REDACTED]');
    expect(redactText('Missing bearer authentication header')).toBe('Missing bearer authentication header');
    const obj = redactValue({
      api_key: secrets[10],
      access_key: secrets[11],
      private_key: secrets[12],
      credential: secrets[13],
      session: secrets[14]
    });
    expect(obj).toEqual({
      api_key: '[REDACTED]',
      access_key: '[REDACTED]',
      private_key: '[REDACTED]',
      credential: '[REDACTED]',
      session: '[REDACTED]'
    });
  });
});

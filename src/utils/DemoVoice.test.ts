import { describe, expect, it } from 'vitest';
import { mustWaitForVoice, nextVoiceRoundSeconds } from './DemoVoice';

const MINUTE_MS = 60 * 1000;

describe('DemoVoice', () => {
  describe(nextVoiceRoundSeconds, () => {
    it('retries every 10 minutes during the first hour', () => {
      expect(nextVoiceRoundSeconds(5 * MINUTE_MS)).toBe(600);
    });

    it('retries every 30 minutes after the first hour', () => {
      expect(nextVoiceRoundSeconds(60 * MINUTE_MS)).toBe(1800);
    });

    it('gives up after a day', () => {
      expect(nextVoiceRoundSeconds(24 * 60 * MINUTE_MS)).toBeNull();
    });
  });

  describe(mustWaitForVoice, () => {
    const url = 'https://demo.girhouse.com/hotel';
    const email = { body: `Ecco la demo: ${url}`, url, version: 'c' as const };

    it('holds an email whose demo has no voice', () => {
      expect(mustWaitForVoice({ ...email, voice: 'failed' })).toBeTruthy();
    });

    it('holds an email whose demo has no script yet', () => {
      expect(mustWaitForVoice({ ...email, voice: undefined })).toBeTruthy();
    });

    it('releases an email whose demo is voiced', () => {
      expect(mustWaitForVoice({ ...email, voice: 'ready' })).toBeFalsy();
    });

    it('releases an email without the demo link', () => {
      expect(mustWaitForVoice({ ...email, body: 'Ciao', voice: 'failed' })).toBeFalsy();
    });

    it('releases an email with an old version of the demo', () => {
      expect(mustWaitForVoice({ ...email, version: 'a', voice: undefined })).toBeFalsy();
    });
  });
});

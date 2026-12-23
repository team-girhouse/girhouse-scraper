/** How long a demo with missing voices keeps being tried before the team has to step in. */
const GIVE_UP_MS = 24 * 60 * 60 * 1000;

/** For the first hour a new round starts this often, since most outages are short. */
const SHORT_WAIT_SECONDS = 10 * 60;

const LONG_WAIT_SECONDS = 30 * 60;

const FIRST_HOUR_MS = 60 * 60 * 1000;

/**
 * Tells how long to wait before voicing again the lines a demo still misses.
 * @param elapsedMs How long ago the first voices were asked.
 * @returns The seconds to wait, or null once it is time to give up.
 */
export const nextVoiceRoundSeconds = (elapsedMs: number) => {
  if (elapsedMs >= GIVE_UP_MS) {
    return null;
  }

  return elapsedMs < FIRST_HOUR_MS ? SHORT_WAIT_SECONDS : LONG_WAIT_SECONDS;
};

/**
 * Tells whether an email carries the link of a demo whose video is not fully voiced yet.
 * Versions A and B do not wait for the voice.
 * @param options The check inputs.
 * @param options.body The email body.
 * @param options.url The demo's public link.
 * @param options.version The demo's version.
 * @param options.voice Where its voice stands, missing before the script is written.
 * @returns Whether the email must wait.
 */
export const mustWaitForVoice = (options: {
  body: string;
  url: string;
  version: 'a' | 'b' | 'c';
  voice: 'pending' | 'ready' | 'failed' | undefined;
}) => options.version === 'c' && options.voice !== 'ready' && options.body.includes(options.url);

import * as z from 'zod';
import { Env } from '@/libs/Env';
import { requireEnv } from '@/utils/Helpers';

const CLICKUP_API_URL = 'https://api.clickup.com/api';

const CALL_TIMEOUT_MS = 15_000;

const teamsSchema = z.object({ teams: z.array(z.object({ id: z.string() })).min(1) });

const channelSchema = z.object({ data: z.object({ id: z.string() }) });

/**
 * Tells whether the bot can write on ClickUp.
 * @returns Whether its token is set.
 */
export const isClickUpConfigured = () => Boolean(Env.CLICKUP_BOT_TOKEN);

/**
 * Calls ClickUp as the Girhouse bot.
 * @param path The endpoint path, version included.
 * @param body The JSON body, sent as a POST when present.
 * @returns The parsed response.
 * @throws {Error} When the token is missing or ClickUp refuses the call.
 */
const clickUp = async (path: string, body?: Record<string, unknown>): Promise<unknown> => {
  const response = await fetch(`${CLICKUP_API_URL}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: requireEnv('CLICKUP_BOT_TOKEN', Env.CLICKUP_BOT_TOKEN),
      'Content-Type': 'application/json',
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`ClickUp answered ${response.status}: ${await response.text()}`);
  }

  return await response.json();
};

/**
 * Sends a direct message from the Girhouse bot, in the chat it already has with the person.
 * @param options The message.
 * @param options.userId The ClickUp user who gets it.
 * @param options.markdown The text.
 * @throws {Error} When ClickUp refuses it.
 */
export const sendClickUpMessage = async (options: { userId: string; markdown: string }) => {
  const { teams } = teamsSchema.parse(await clickUp('/v2/team'));
  const chat = `/v3/workspaces/${teams[0]?.id}/chat/channels`;
  const channel = channelSchema.parse(
    await clickUp(`${chat}/direct_message`, { user_ids: [options.userId] }),
  );

  await clickUp(`${chat}/${channel.data.id}/messages`, {
    type: 'message',
    content: options.markdown,
    content_format: 'text/md',
  });
};

import { eq } from 'drizzle-orm';
import { createTranslator } from 'next-intl';
import itMessages from '@/locales/it.json';
import { demoSchema } from '@/models/Schema';
import { isClickUpConfigured, sendClickUpMessage } from '@/services/ClickUp';
import { getBaseUrl } from '@/utils/Helpers';
import { db } from './DB';
import { demoUrl } from './DemoLinks';
import { Env } from './Env';
import { logger } from './Logger';

/** Long enough to tell the cause, such as credits that ran out. */
const REASON_LENGTH = 400;

type DemoProblem = 'voice_delayed' | 'voice_failed' | 'voice_recovered' | 'email_held' | 'stopped';

const translator = () =>
  createTranslator({ locale: 'it', messages: itMessages, namespace: 'DemoAlerts' });

/**
 * Sends the team a message on ClickUp without failing the caller.
 * @param markdown The text.
 * @returns Whether it was sent.
 */
const sendSafely = async (markdown: string) => {
  if (!isClickUpConfigured()) {
    logger.warn('CLICKUP_BOT_TOKEN is not set, so this demo alert was not sent: {markdown}', {
      markdown,
    });

    return false;
  }

  try {
    await sendClickUpMessage({ userId: Env.CLICKUP_ALERT_USER_ID, markdown });

    return true;
  } catch (error) {
    logger.error('Could not send a demo alert on ClickUp: {error}', {
      error: error instanceof Error ? error.message : String(error),
    });

    return false;
  }
};

/**
 * Tells the team on ClickUp about a problem with a demo, or that it is solved.
 * @param options The alert.
 * @param options.demoId The demo.
 * @param options.problem What happened.
 * @param options.reason The technical cause, if known.
 * @param options.missing How many lines have no voice.
 * @returns Whether the message was sent.
 */
export const alertDemoProblem = async (options: {
  demoId: string;
  problem: DemoProblem;
  reason?: string | null;
  missing?: number;
}) => {
  const demo = await db.query.demoSchema.findFirst({
    columns: { slug: true, data: true, conversationId: true },
    where: eq(demoSchema.id, options.demoId),
  });

  if (!demo) {
    return false;
  }

  const t = translator();
  const parts = [
    t(options.problem, { company: demo.data.company, count: options.missing ?? 0 }),
    options.reason ? t('reason', { reason: options.reason.slice(0, REASON_LENGTH) }) : null,
    t('links', {
      // Opened as a preview, so the team's visit is not counted as the lead's
      demo: `${demoUrl(demo.slug)}?anteprima=1`,
      conversation: `${getBaseUrl()}/it/dashboard/replies/${demo.conversationId}`,
    }),
  ];

  return await sendSafely(parts.filter(Boolean).join('\n\n'));
};

/**
 * Tells the team on ClickUp that a funnel lead's demo could not be built at all.
 * @param options The alert.
 * @param options.company The business that asked for it.
 * @param options.error What went wrong.
 */
export const alertDemoNotBuilt = async (options: { company: string; error: unknown }) => {
  const t = translator();
  const reason = options.error instanceof Error ? options.error.message : String(options.error);

  await sendSafely(
    [
      t('not_built', { company: options.company }),
      t('reason', { reason: reason.slice(0, REASON_LENGTH) }),
    ].join('\n\n'),
  );
};

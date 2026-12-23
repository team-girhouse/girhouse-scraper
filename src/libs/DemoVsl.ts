import { setTimeout as sleep } from 'node:timers/promises';
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { createTranslator } from 'next-intl';
import sharp from 'sharp';
import * as z from 'zod';
import { newVideoOffer, videoOfferOf } from '@/components/demo/vsl/DiyCosts';
import {
  buildVideoScenes,
  isPortraitLine,
  VIDEO_CLOSING,
  portraitLine,
  videoClosingOf,
  videoLineMarkup,
  videoLinesToVoice,
} from '@/components/demo/vsl/VideoScript';
import { vslLineValues, withVslChat } from '@/components/demo/vsl/VslScript';
import enMessages from '@/locales/en.json';
import itMessages from '@/locales/it.json';
import type { DemoVsl } from '@/models/Schema';
import {
  conversationSchema,
  demoPhotoSchema,
  demoSchema,
  demoVoiceSchema,
  jobSchema,
} from '@/models/Schema';
import { toDemoVsl, writeDemoVsl } from '@/services/DemoVslWriter';
import { speakAsHost } from '@/services/ElevenLabs';
import { GeminiRateLimitError, speakWithGemini } from '@/services/Gemini';
import { createKieTask, downloadFromKie, readKieTask } from '@/services/Kie';
import type { DemoLanguage } from '@/utils/DemoLanguage';
import { demoLanguageOf } from '@/utils/DemoLanguage';
import { nextVoiceRoundSeconds } from '@/utils/DemoVoice';
import {
  GIGI_VOICE_NAME,
  GIGI_VOICE_STYLE,
  GIGI_VOICE_STYLE_EN,
  toSpokenText,
} from '@/utils/GigiVoice';
import type { Narrator } from '@/utils/HostVoice';
import { HOST_VOICE_SAMPLE_RATE } from '@/utils/HostVoice';
import { pcmToMp3, voiceToMp3 } from '@/utils/Mp3';
import { getAutomationSettings } from './AutomationSettings';
import { db } from './DB';
import { alertDemoProblem } from './DemoAlerts';
import { loadDemoReviews } from './DemoReviews';
import { notifyFunnelDemoSafely } from './FunnelNotify';
import { completeJob, enqueue, pollDelaySeconds, rescheduleJob } from './JobQueue';
import { logger } from './Logger';
import { recordCopywritingUsage, recordKieUsage } from './Usage';

type Job = typeof jobSchema.$inferSelect;

type Demo = typeof demoSchema.$inferSelect;

const PHOTO_MODEL = 'nano-banana-2-1';

/** Added to every prompt the AI writes, so the photos look alike. */
const PHOTO_STYLE =
  'Candid documentary photograph, natural light, shallow depth of field, realistic, 35mm. No text, no logos, no captions, no readable words on screens or paper.';

/** Wide enough for the frame on a large screen. */
const PHOTO_WIDTH = 1920;

/** The tall photos for phones: sharp on a phone held upright. */
const PORTRAIT_WIDTH = 1080;

const PHOTO_QUALITY = 86;

/** Past this, a round ends: photos not made are given up on, missing voices wait for the next one. */
const VOICE_TIMEOUT_MS = 15 * 60 * 1000;

/** A photo Kie fails is asked again this many times. */
const VOICE_RETRIES = 1;

/** Gigi's voice on Kie: Gemini's "Achird", the same one Gemini's own API gives. */
const VOICE_MODEL = 'google/gemini-3-8-flash-tts';

/** Kie usually voices a line in 5 to 20 seconds; past this the line goes to Gemini's own API. */
const KIE_VOICE_WAIT_MS = 30_000;

const KIE_VOICE_POLL_MS = 2500;

/** A line is asked this many times in the first round, and once in each later one. */
const VOICE_ATTEMPTS = 3;

/** Lines voiced at once. */
const VOICE_BATCH = 6;

/**
 * Each run starts new lines for this long, then leaves the rest to the next run: a line can
 * still take Kie's wait plus a Gemini call, within the cron's limit.
 */
const VOICE_BUDGET_MS = 25_000;

const taskSchema = z.object({
  // Jobs from before the photos only voiced
  kind: z.enum(['voice', 'photo']).default('voice'),
  line: z.string(),
  // What the voice says, or the prompt of the photo
  text: z.string(),
  taskId: z.string(),
  retries: z.number().int(),
  url: z.string().nullable(),
  // What Kie charged once it is made
  credits: z.number().default(0),
  // Kie or Gemini gave up on it for good
  isFailed: z.boolean(),
  // Why the last attempt at the voice failed
  error: z.string().nullish(),
  // The `demo_voice` row the voice was stored in as soon as it was made
  voiceId: z.uuid().nullable().default(null),
  // The language the voice speaks; jobs from before English demos are Italian
  language: z.enum(['it', 'en']).default('it'),
});

const payloadSchema = z.object({
  demoId: z.uuid(),
  // Stamps the version B this job writes, so a newer request makes it stop
  generatedAt: z.string(),
  phase: z.enum(['script', 'voice_start', 'voice_poll']),
  // Who tells the video the script phase writes
  narrator: z.enum(['gigi', 'gianmarco']).default('gigi'),
  tasks: z.array(taskSchema).default([]),
  voiceStartedAt: z.number().optional(),
  // When the current round of attempts started; the first one starts with the voices
  roundStartedAt: z.number().optional(),
  // Set once the team was told that voices are missing
  alertedAt: z.number().optional(),
});

type Payload = z.infer<typeof payloadSchema>;

type KieTask = z.infer<typeof taskSchema>;

/**
 * Reads what the lines the page shows say, with the facts the page reads.
 * @param demo The demo.
 * @param vsl The version whose chat the lines name.
 * @returns The snapshot with version B's chat, the reviews and the line values.
 */
const loadLineContext = async (demo: Demo, vsl: Pick<DemoVsl, 'chat' | 'offer'>) => {
  const settings = await getAutomationSettings(demo.organizationId);
  const { reviews } = await loadDemoReviews({
    data: demo.data,
    formatWhen: (date) => date.toISOString(),
  });
  const data = withVslChat(demo.data, vsl);
  const values = vslLineValues({
    company: data.company,
    customer: data.chat.customerName,
    reviews,
    offer: videoOfferOf(vsl),
    slots: settings.onboardingSlotsPerMonth,
  });

  return { data, values };
};

/**
 * Finds who a demo's spend is billed to: the conversation it was made for.
 * @param demo The demo.
 * @returns The conversation's owner and campaign, or undefined once it is gone.
 */
const findDemoOwner = async (demo: Demo) =>
  await db.query.conversationSchema.findFirst({
    columns: { userId: true, organizationId: true, campaignId: true },
    where: eq(conversationSchema.id, demo.conversationId),
  });

/**
 * Writes version B's script from the demo already built, and stores it waiting for its voice.
 * @param demo The demo.
 * @param generatedAt The stamp of this version B.
 * @param narrator Who tells the video.
 * @throws {Error} When the AI answer does not parse, so the job retries.
 */
const writeScript = async (demo: Demo, generatedAt: string, narrator: Narrator) => {
  const settings = await getAutomationSettings(demo.organizationId);

  const { texts, call } = await writeDemoVsl({
    model: settings.classificationModel,
    data: demo.data,
    notes: demo.guidance,
    narrator,
  });

  const conversation = await findDemoOwner(demo);

  // Recorded before the answer is checked: an unparsable answer is still billed
  if (conversation) {
    await recordCopywritingUsage({
      userId: conversation.userId,
      organizationId: conversation.organizationId,
      campaignId: conversation.campaignId,
      sequence: call,
    });
  }

  if (!texts) {
    throw new Error(`${call.model} returned no parsable video for demo ${demo.id}`);
  }

  const vsl: DemoVsl = {
    ...toDemoVsl(texts),
    closing: VIDEO_CLOSING,
    offer: newVideoOffer(settings.monthlyPrice),
    narrator,
    generatedAt,
  };

  await db.update(demoSchema).set({ vsl, version: 'c' }).where(eq(demoSchema.id, demo.id));
};

/**
 * Lists what Gigi says in version B, written exactly as the page will show it.
 * @param demo The demo, with its version B.
 * @param vsl Its version B.
 * @returns Each line and its spoken text, empty ones left out.
 */
const renderVoiceLines = async (demo: Demo, vsl: DemoVsl) => {
  const context = await loadLineContext(demo, vsl);
  const locale = demoLanguageOf(demo.guidance);
  const t = createTranslator({
    locale,
    messages: locale === 'en' ? enMessages : itMessages,
    namespace: 'DemoPage',
  });
  const closing = videoClosingOf(vsl) ?? VIDEO_CLOSING;
  const scenes = buildVideoScenes({ data: context.data, closing, offer: videoOfferOf(vsl) });

  return videoLinesToVoice(scenes, closing)
    .map((line) => ({
      line,
      text: toSpokenText(
        videoLineMarkup({
          line,
          vsl,
          translate: (key) => t.markup(key, context.values),
        }),
      ),
    }))
    .filter((entry) => entry.text);
};

/**
 * Waits for Kie to voice a line, for as long as a run can spare.
 * @param taskId The Kie task.
 * @returns The voice's file and what Kie charged.
 * @throws {Error} When Kie fails the line or takes too long.
 */
const waitForKieVoice = async (taskId: string) => {
  const startedAt = Date.now();

  while (Date.now() - startedAt < KIE_VOICE_WAIT_MS) {
    // oxlint-disable-next-line no-await-in-loop
    await sleep(KIE_VOICE_POLL_MS);
    // oxlint-disable-next-line no-await-in-loop
    const result = await readKieTask(taskId);

    if (result) {
      return result;
    }
  }

  throw new Error(`Kie task ${taskId} took longer than ${KIE_VOICE_WAIT_MS / 1000} seconds`);
};

/**
 * Says one of Gigi's lines with Gemini's "Achird" on Kie, which bills the photos too, and on
 * Gemini's own API when Kie fails or is slow: Kie's Gemini voices timed out from 25/11, so
 * from 28/11 to 21/12 every line came from Gemini's API, until its prepaid credits ran out.
 * Gianmarco's own cloned voice, from the recordings in `host_voice`, was used on 29/10 and set
 * aside when Gigi came back (see commit 3204160).
 * @param options The line.
 * @param options.text What he says.
 * @param options.language The language he says it in.
 * @param options.owner Who Kie's cost is billed to, if the demo still has one.
 * @returns The MP3 and its length in seconds.
 * @throws {GeminiRateLimitError} When Kie failed and Gemini asks to slow down.
 * @throws {Error} When both failed, with both reasons.
 */
const speakAsGigi = async (options: {
  text: string;
  language: DemoLanguage;
  owner: Awaited<ReturnType<typeof findDemoOwner>>;
}) => {
  // The brand is spelled "Giraus" so an Italian voice says it right; an English one reads it as written
  const text =
    options.language === 'en' ? options.text.replaceAll('Giraus', 'Girhouse') : options.text;
  const style = options.language === 'en' ? GIGI_VOICE_STYLE_EN : GIGI_VOICE_STYLE;

  let kieError = '';

  try {
    const taskId = await createKieTask(VOICE_MODEL, {
      speakers: [{ speaker_id: 'Speaker 1', voice_name: GIGI_VOICE_NAME }],
      dialogue_turns: [{ speaker_id: 'Speaker 1', style, text }],
    });
    const voice = await waitForKieVoice(taskId);

    // Recorded before the download: Kie charges for it even if fetching it fails
    if (options.owner) {
      await recordKieUsage({
        userId: options.owner.userId,
        organizationId: options.owner.organizationId,
        campaignId: options.owner.campaignId ?? undefined,
        taskId,
        model: VOICE_MODEL,
        credits: voice.credits,
      });
    }

    return voiceToMp3(await downloadFromKie(voice.url));
  } catch (error) {
    kieError = error instanceof Error ? error.message : String(error);
    logger.warn('Kie could not voice a line, so Gemini does: {error}', { error: kieError });
  }

  try {
    return voiceToMp3(await speakWithGemini({ text, voice: GIGI_VOICE_NAME, style }));
  } catch (error) {
    if (error instanceof GeminiRateLimitError) {
      throw error;
    }

    throw new Error(`${kieError} / ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
};

/**
 * Asks Kie for the photo behind one of Gigi's lines, wide or tall.
 * @param prompt What it shows, as the AI wrote it.
 * @param isPortrait Whether it is the tall one for phones.
 * @returns The Kie task.
 */
const startPhoto = async (prompt: string, isPortrait: boolean) =>
  await createKieTask(PHOTO_MODEL, {
    prompt: `${prompt} ${PHOTO_STYLE}`,
    aspect_ratio: isPortrait ? '9:16' : '16:9',
    resolution: '2K',
    output_format: 'jpg',
  });

/**
 * Asks Kie for a photo.
 * @param task The photo to make.
 * @returns The Kie task.
 */
const startTask = async (task: Pick<KieTask, 'line' | 'text'>) =>
  await startPhoto(task.text, isPortraitLine(task.line));

/**
 * Asks Kie for a photo, giving it up when Kie refuses, such as when its credits run out, so
 * the voices are still made and the line only goes without its photo.
 * @param task The photo to make.
 * @returns The Kie task, or a photo given up on.
 */
const startPhotoTask = async (task: Pick<KieTask, 'line' | 'text'>) => {
  try {
    return { taskId: await startTask(task), isFailed: false };
  } catch (error) {
    logger.warn('Kie could not start the photo of {line}: {error}', {
      line: task.line,
      error: error instanceof Error ? error.message : String(error),
    });

    return { taskId: '', isFailed: true };
  }
};

/**
 * Reads where one photo stands, asking again once when Kie failed it. Voices are made apart.
 * @param task The task.
 * @returns The task, updated.
 */
const pollTask = async (task: KieTask): Promise<KieTask> => {
  if (task.kind === 'voice' || task.url || task.isFailed) {
    return task;
  }

  try {
    return { ...task, ...(await readKieTask(task.taskId)) };
  } catch (error) {
    if (task.retries >= VOICE_RETRIES) {
      logger.warn('Kie could not make the {kind} of {line}: {error}', {
        kind: task.kind,
        line: task.line,
        error: error instanceof Error ? error.message : String(error),
      });

      return { ...task, isFailed: true };
    }

    return { ...task, taskId: await startTask(task), retries: task.retries + 1 };
  }
};

/**
 * Voices one line and stores it right away, so a long script spreads over runs.
 * @param options The line.
 * @param options.demoId The demo.
 * @param options.owner Who the voice's cost is billed to.
 * @param options.task The voice task.
 * @returns The task, with the stored voice, one more attempt, or given up on; null when Gemini
 * asked to slow down, which does not count as an attempt.
 */
const voiceLine = async (options: {
  demoId: string;
  owner: Awaited<ReturnType<typeof findDemoOwner>>;
  task: KieTask;
}): Promise<KieTask | null> => {
  const { demoId, task } = options;

  try {
    const voice = await speakAsGigi({
      text: task.text,
      language: task.language,
      owner: options.owner,
    });
    const [row] = await db
      .insert(demoVoiceSchema)
      .values({
        demoId,
        line: task.line,
        text: task.text,
        contentType: 'audio/mpeg',
        data: voice.data.toString('base64'),
        seconds: voice.seconds,
      })
      .returning({ id: demoVoiceSchema.id });

    return { ...task, voiceId: row?.id ?? null };
  } catch (error) {
    if (error instanceof GeminiRateLimitError) {
      return null;
    }

    const retries = task.retries + 1;
    const isFailed = retries >= VOICE_ATTEMPTS;
    const message = error instanceof Error ? error.message : String(error);

    if (isFailed) {
      logger.warn('Neither Kie nor Gemini could voice {line}: {error}', {
        line: task.line,
        error: message,
      });
    }

    return { ...task, retries, isFailed, error: message };
  }
};

/**
 * Tells whether a voice is still to be made.
 * @param task The task.
 * @returns Whether it is a voice not yet stored nor given up on.
 */
const isPendingVoice = (task: KieTask) => task.kind === 'voice' && !task.voiceId && !task.isFailed;

/**
 * Voices the lines still waiting, a few at a time, for as long as one run allows and until
 * Gemini, standing in for Kie, asks to slow down.
 * @param demo The demo.
 * @param tasks The voice and photo tasks.
 * @returns The tasks, updated.
 */
const voicePendingLines = async (demo: Demo, tasks: KieTask[]) => {
  const startedAt = Date.now();
  const pending = tasks.filter(isPendingVoice);
  const updated = new Map<KieTask, KieTask>();
  const owner = pending.length > 0 ? await findDemoOwner(demo) : undefined;

  let isRateLimited = false;

  for (
    let index = 0;
    index < pending.length && !isRateLimited && Date.now() - startedAt < VOICE_BUDGET_MS;
    index += VOICE_BATCH
  ) {
    const batch = pending.slice(index, index + VOICE_BATCH);
    // oxlint-disable-next-line no-await-in-loop
    const voiced = await Promise.all(
      batch.map(async (task) => await voiceLine({ demoId: demo.id, owner, task })),
    );

    for (const [position, task] of batch.entries()) {
      const result = voiced[position];

      isRateLimited ||= result === null;
      updated.set(task, result ?? task);
    }
  }

  return tasks.map((task) => updated.get(task) ?? task);
};

/**
 * Says every line in Gianmarco's cloned voice. ElevenLabs answers at once, so this runs
 * when the photos are in, right before everything is stored.
 * @param demo The demo.
 * @param vsl Its script.
 * @returns Each line, what it says and the MP3; lines ElevenLabs refused are left out.
 */
const voiceAsHost = async (demo: Demo, vsl: DemoVsl) => {
  const voiced: (ReturnType<typeof pcmToMp3> & { line: string; text: string })[] = [];

  for (const entry of await renderVoiceLines(demo, vsl)) {
    try {
      // One at a time, like the Kie voices
      // oxlint-disable-next-line no-await-in-loop
      const samples = await speakAsHost(entry.text);

      voiced.push({ ...entry, ...pcmToMp3(samples, HOST_VOICE_SAMPLE_RATE) });
    } catch (error) {
      // Only typed, like a voice Kie gave up on
      logger.warn('ElevenLabs could not voice {line}: {error}', {
        line: entry.line,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return voiced;
};

/**
 * Downloads one photo Kie made, shrunk to what the frame shows.
 * @param task The photo task, done.
 * @returns The line, its prompt and the JPEG.
 */
const downloadPhoto = async (task: KieTask & { url: string }) => ({
  line: task.line,
  prompt: task.text,
  data: await sharp(await downloadFromKie(task.url))
    .resize({
      width: isPortraitLine(task.line) ? PORTRAIT_WIDTH : PHOTO_WIDTH,
      withoutEnlargement: true,
    })
    .jpeg({ quality: PHOTO_QUALITY, mozjpeg: true })
    .toBuffer(),
});

/**
 * Downloads the photos Kie made, stores them in place of the demo's old ones, keeps only the
 * voices this version made and marks version B as voiced, only when no line lacks its voice.
 * @param demo The demo.
 * @param tasks The voice and photo tasks.
 * @returns How many lines have no voice.
 */
const storeResults = async (demo: Demo, tasks: KieTask[]) => {
  const voiced = demo.vsl?.narrator === 'gianmarco' ? await voiceAsHost(demo, demo.vsl) : [];
  const photos: Awaited<ReturnType<typeof downloadPhoto>>[] = [];
  // The voices are stored as they are made: the older ones go
  const keptVoiceIds = tasks.flatMap((task) => (task.voiceId ? [task.voiceId] : []));

  const hostLines =
    demo.vsl?.narrator === 'gianmarco' ? await renderVoiceLines(demo, demo.vsl) : null;
  const lineCount = hostLines?.length ?? tasks.filter((task) => task.kind === 'voice').length;
  const missing = lineCount - voiced.length - keptVoiceIds.length;

  // One at a time: Kie's file host drops connections when many come at once
  for (const task of tasks) {
    if (task.url && task.kind === 'photo') {
      // oxlint-disable-next-line no-await-in-loop
      photos.push(await downloadPhoto({ ...task, url: task.url }));
    }
  }

  await db.transaction(async (tx) => {
    await tx
      .delete(demoVoiceSchema)
      .where(
        and(
          eq(demoVoiceSchema.demoId, demo.id),
          keptVoiceIds.length > 0 ? notInArray(demoVoiceSchema.id, keptVoiceIds) : undefined,
        ),
      );
    await tx.delete(demoPhotoSchema).where(eq(demoPhotoSchema.demoId, demo.id));

    if (voiced.length > 0) {
      await tx.insert(demoVoiceSchema).values(
        voiced.map((voice) => ({
          demoId: demo.id,
          line: voice.line,
          text: voice.text,
          contentType: 'audio/mpeg',
          data: voice.data.toString('base64'),
          seconds: voice.seconds,
        })),
      );
    }

    if (photos.length > 0) {
      await tx.insert(demoPhotoSchema).values(
        photos.map((photo) => ({
          demoId: demo.id,
          line: photo.line,
          prompt: photo.prompt,
          contentType: 'image/jpeg',
          data: photo.data.toString('base64'),
        })),
      );
    }

    await tx
      .update(demoSchema)
      .set({
        vsl: sql`jsonb_set(${demoSchema.vsl}, '{voice}', ${JSON.stringify(missing === 0 ? 'ready' : 'failed')}::jsonb)`,
      })
      .where(eq(demoSchema.id, demo.id));
  });

  return missing;
};

/**
 * Prepares another round for the voices a demo still misses. Photos not made are given up on.
 * @param tasks The voice and photo tasks.
 * @returns The tasks, with one more attempt for each missing voice.
 */
const startVoiceRound = (tasks: KieTask[]) =>
  tasks.map((task) => {
    if (task.kind === 'photo') {
      return { ...task, isFailed: !task.url };
    }

    return task.voiceId ? task : { ...task, isFailed: false, retries: VOICE_ATTEMPTS - 1 };
  });

/**
 * Reads where Kie's photos stand, recording what each one cost as soon as it is made.
 * @param demo The demo.
 * @param tasks The voice and photo tasks.
 * @returns The tasks, updated.
 */
const pollPhotos = async (demo: Demo, tasks: KieTask[]) => {
  const polledTasks: KieTask[] = [];
  const owner = await findDemoOwner(demo);

  for (const task of tasks) {
    // oxlint-disable-next-line no-await-in-loop
    const polled = await pollTask(task);

    // Recorded as soon as it is made: Kie charges for it even if storing it fails
    if (owner && polled.url && !task.url) {
      // oxlint-disable-next-line no-await-in-loop
      await recordKieUsage({
        userId: owner.userId,
        organizationId: owner.organizationId,
        campaignId: owner.campaignId ?? undefined,
        taskId: polled.taskId,
        model: PHOTO_MODEL,
        credits: polled.credits,
      });
    }

    polledTasks.push(polled);
  }

  return polledTasks;
};

/**
 * Ends a round of voices: the demo is stored and its link sent only when no line lacks its
 * voice; otherwise the team is told and another round is planned, until it is time to give up.
 * @param options The round.
 * @param options.demo The demo.
 * @param options.payload Where version B stands.
 * @param options.tasks The voice and photo tasks, updated.
 * @param options.elapsed How long ago the first voices were asked, in milliseconds.
 * @returns The next round and when it starts, or null once it is done.
 */
const finishVoices = async (options: {
  demo: Demo;
  payload: Payload;
  tasks: KieTask[];
  elapsed: number;
}) => {
  const { demo, payload, tasks, elapsed } = options;
  const unvoiced = tasks.filter((task) => task.kind === 'voice' && !task.voiceId);
  const reason = unvoiced.find((task) => task.error)?.error;
  const waitSeconds = unvoiced.length > 0 ? nextVoiceRoundSeconds(elapsed) : null;

  // The demo stays unsent and the missing lines are asked again later
  if (waitSeconds !== null) {
    const isAlerted =
      payload.alertedAt !== undefined ||
      (await alertDemoProblem({
        demoId: demo.id,
        problem: 'voice_delayed',
        reason,
        missing: unvoiced.length,
      }));

    return {
      payload: {
        ...payload,
        tasks: startVoiceRound(tasks),
        roundStartedAt: Date.now() + waitSeconds * 1000,
        alertedAt: isAlerted ? (payload.alertedAt ?? Date.now()) : undefined,
      },
      delaySeconds: waitSeconds,
    };
  }

  const missing = await storeResults(demo, tasks);

  if (missing > 0) {
    await alertDemoProblem({ demoId: demo.id, problem: 'voice_failed', reason, missing });

    return null;
  }

  // A funnel lead gets the link on WhatsApp once the video is done
  await notifyFunnelDemoSafely(demo.id);

  if (payload.alertedAt) {
    await alertDemoProblem({ demoId: demo.id, problem: 'voice_recovered' });
  }

  return null;
};

/**
 * Moves version B on by one phase: the script, then the voice and photo tasks, then their results.
 * @param payload Where version B stands.
 * @returns Where it stands next and when to look again, or null once it is done.
 */
export const advanceDemoVsl = async (
  payload: Payload,
): Promise<{ payload: Payload; delaySeconds: number } | null> => {
  const demo = await db.query.demoSchema.findFirst({ where: eq(demoSchema.id, payload.demoId) });

  // Gone, or a newer request took over: nothing left to do
  if (!demo || (payload.phase !== 'script' && demo.vsl?.generatedAt !== payload.generatedAt)) {
    return null;
  }

  if (payload.phase === 'script') {
    await writeScript(demo, payload.generatedAt, payload.narrator);

    return { payload: { ...payload, phase: 'voice_start' }, delaySeconds: 0 };
  }

  if (payload.phase === 'voice_start' && demo.vsl) {
    const tasks: KieTask[] = [];
    // Gianmarco's voice comes from ElevenLabs at the end, not from Kie
    const lines = demo.vsl.narrator === 'gianmarco' ? [] : await renderVoiceLines(demo, demo.vsl);
    const language = demoLanguageOf(demo.guidance);
    const entries = [
      ...lines.map((entry) => ({
        ...entry,
        kind: 'voice' as const,
        language,
      })),
      // Version C has a tall photo for phones next to each wide one
      ...Object.entries(demo.vsl.images ?? {}).flatMap(([line, text]) =>
        (demo.version === 'c' ? [line, portraitLine(line)] : [line]).map((key) => ({
          line: key,
          text,
          kind: 'photo' as const,
          language,
        })),
      ),
    ];

    // One at a time: Kie refuses calls that come too fast
    for (const entry of entries) {
      const started =
        entry.kind === 'photo'
          ? // oxlint-disable-next-line no-await-in-loop
            await startPhotoTask(entry)
          : { taskId: '', isFailed: false };

      tasks.push({
        ...entry,
        ...started,
        retries: 0,
        url: null,
        credits: 0,
        voiceId: null,
      });
    }

    return {
      payload: { ...payload, phase: 'voice_poll', tasks, voiceStartedAt: Date.now() },
      delaySeconds: pollDelaySeconds(0),
    };
  }

  const tasks = await voicePendingLines(demo, await pollPhotos(demo, payload.tasks));
  const elapsed = Date.now() - (payload.voiceStartedAt ?? Date.now());
  const isWaiting = tasks.some(
    (task) => !task.isFailed && (task.kind === 'voice' ? !task.voiceId : !task.url),
  );

  const roundElapsed = payload.roundStartedAt ? Date.now() - payload.roundStartedAt : elapsed;

  if (isWaiting && roundElapsed < VOICE_TIMEOUT_MS) {
    // Lines left over by a run's time limit are voiced on the next cron
    const delaySeconds = tasks.some(isPendingVoice) ? 0 : pollDelaySeconds(elapsed);

    return { payload: { ...payload, tasks }, delaySeconds };
  }

  return await finishVoices({ demo, payload, tasks, elapsed });
};

/**
 * Runs one phase of version B for the worker.
 * @param job The `demo_vsl` job.
 */
const runDemoVslJob = async (job: Job) => {
  const next = await advanceDemoVsl(payloadSchema.parse(job.payload));

  await (next ? rescheduleJob({ jobId: job.id, ...next }) : completeJob(job.id));
};

export const demoVslJobHandlers = {
  demo_vsl: runDemoVslJob,
};

/**
 * Marks a version B whose job ran out of attempts as unvoiced, so its link is not sent, and
 * tells the team.
 * @param job The abandoned job.
 * @param message The last error.
 */
export const markDemoVslAbandoned = async (job: Job, message: string) => {
  const payload = payloadSchema.safeParse(job.payload);

  logger.warn('Version B of demo {demoId} was abandoned: {error}', {
    demoId: payload.data?.demoId,
    error: message,
  });

  if (!payload.success) {
    return;
  }

  await db
    .update(demoSchema)
    .set({ vsl: sql`jsonb_set(${demoSchema.vsl}, '{voice}', '"failed"'::jsonb)` })
    .where(
      and(
        eq(demoSchema.id, payload.data.demoId),
        sql`${demoSchema.vsl}->>'generatedAt' = ${payload.data.generatedAt}`,
      ),
    );
  await alertDemoProblem({ demoId: payload.data.demoId, problem: 'stopped', reason: message });
};

/**
 * Finds the `demo_vsl` jobs still to run for a demo.
 * @param demoId The demo.
 * @returns The jobs, queued or running.
 */
const findVslJobs = async (demoId: string) =>
  await db
    .select({ id: jobSchema.id, status: jobSchema.status })
    .from(jobSchema)
    .where(
      and(
        eq(jobSchema.type, 'demo_vsl'),
        inArray(jobSchema.status, ['queued', 'running']),
        sql`${jobSchema.payload}->>'demoId' = ${demoId}`,
      ),
    );

/**
 * Writes, voices and illustrates version B of a demo again, in the background. A request still queued
 * is dropped, so only the newest one is built.
 * @param demoId The demo.
 */
export const requestDemoVsl = async (demoId: string) => {
  const jobs = await findVslJobs(demoId);
  const queued = jobs.filter((job) => job.status === 'queued');

  if (queued.length > 0) {
    await db
      .update(jobSchema)
      .set({ status: 'done' })
      .where(
        inArray(
          jobSchema.id,
          queued.map((job) => job.id),
        ),
      );
  }

  await enqueue([
    {
      type: 'demo_vsl',
      payload: { demoId, generatedAt: new Date().toISOString(), phase: 'script' },
    },
  ]);
};

/**
 * Tells where a demo's version B stands, for the dashboard.
 * @param demo The demo.
 * @returns `building` while a job runs, else the state of its voice, or `none` before any.
 */
export const demoVslStatus = async (demo: Demo) => {
  const jobs = await findVslJobs(demo.id);

  if (jobs.length > 0) {
    return 'building' as const;
  }

  if (!demo.vsl) {
    return 'none' as const;
  }

  return demo.vsl.voice === 'failed' ? ('unvoiced' as const) : ('ready' as const);
};

/**
 * Lists the voices of a demo's version B, without their files.
 * @param demoId The demo.
 * @returns Each line's voice: its id, what it says and its length.
 */
export const getDemoVoices = async (demoId: string) =>
  await db
    .select({
      id: demoVoiceSchema.id,
      line: demoVoiceSchema.line,
      text: demoVoiceSchema.text,
      seconds: demoVoiceSchema.seconds,
    })
    .from(demoVoiceSchema)
    .where(eq(demoVoiceSchema.demoId, demoId));

/**
 * Lists the photos of a demo's version B, without their files.
 * @param demoId The demo.
 * @returns Each photo: its id, the line it goes behind and its prompt.
 */
export const getDemoPhotos = async (demoId: string) =>
  await db
    .select({ id: demoPhotoSchema.id, line: demoPhotoSchema.line, prompt: demoPhotoSchema.prompt })
    .from(demoPhotoSchema)
    .where(eq(demoPhotoSchema.demoId, demoId));

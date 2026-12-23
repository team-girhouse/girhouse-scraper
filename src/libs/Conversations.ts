import type { SQLWrapper } from 'drizzle-orm';
import { and, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import {
  campaignSchema,
  contactSchema,
  conversationEventSchema,
  conversationSchema,
  demoSchema,
  emailSuppressionSchema,
  inboundMessageSchema,
  jobSchema,
  leadSchema,
  objectionSchema,
  outboundEmailSchema,
  replyCategoryEnum,
  replyClassificationSchema,
  userSchema,
  whatsappHandoffSchema,
  whatsappMessageSchema,
} from '@/models/Schema';
import { findContactByEmail, isGhlConfigured, setContactDnd } from '@/services/GoHighLevel';
import {
  addToBlocklist,
  emailText,
  emailTimestamp,
  findReplyThread,
  listLeadEmails,
} from '@/services/Instantly';
import type { ConversationState, ReplyCategory } from '@/utils/ReplyRouting';
import { decideState, needsAnswer } from '@/utils/ReplyRouting';
import type { ClassifiedReplyStatus } from '@/utils/ReplyStatus';
import { categoriesShowing, DEMO_REQUESTED_STATES, toReplyStatus } from '@/utils/ReplyStatus';
import {
  ACCENTED_LETTERS,
  PLAIN_LETTERS,
  splitSearchTerms,
  toLikePattern,
} from '@/utils/SearchTerms';
import { sha256Hex } from '@/utils/Secrets';
import type { InstantlyWebhook } from '@/validations/InstantlyWebhookValidation';
import { REPLY_EVENTS } from '@/validations/InstantlyWebhookValidation';
import { getAutomationSettings } from './AutomationSettings';
import { listInstantlyEmails } from './ConversationThread';
import { db } from './DB';
import { enqueue } from './JobQueue';
import { logger } from './Logger';
import { scheduleNextAction } from './NextAction';

export type Conversation = typeof conversationSchema.$inferSelect;

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Every entry the conversation log can hold. */
export const EVENT_TYPES = [
  'reply_received',
  'reply_simulated',
  'reply_imported',
  'duplicate_ignored',
  'state_changed',
  'classified',
  'objection_created',
  'instantly_blocklisted',
  'test_skipped_instantly_blocklist',
  'reply_while_inactive',
  'paused_manual_reply',
  'classification_overridden',
  'processing_failed',
  'reply_drafted',
  'reply_scheduled',
  'reply_approved',
  'reply_rewritten',
  'reply_discarded',
  'reply_held_kill_switch',
  // The demo it links has no voice yet, so it waits
  'reply_held_demo_voice',
  'reply_cancelled',
  'reply_sent',
  'test_skipped_instantly_send',
  'demo_created',
  'demo_opened',
  'demo_completed',
  'demo_whatsapp_click',
  'demo_phone_left',
  'call_booked',
  'test_skipped_ghl_booking',
  'booking_slot_taken',
  'ghl_opportunity_saved',
  'ghl_opportunity_failed',
  'ghl_dnd_set',
  'ghl_dnd_failed',
  'ghl_appointment_booked',
  'ghl_deal_won',
  'ghl_no_show',
  'ghl_handover',
  'ghl_dnd_received',
  'follow_up_scheduled',
  'follow_up_drafted',
  'follow_up_held_kill_switch',
  'follow_ups_started',
  'follow_ups_cancelled',
  'nudge_drafted',
  'whatsapp_drafted',
  'whatsapp_started',
  'whatsapp_failed',
  'whatsapp_cancelled',
  'whatsapp_reply',
  'test_skipped_ghl_whatsapp',
  'out_of_office_sequence_running',
  'referral_contact_created',
  'referral_contact_skipped',
  'test_skipped_referral_contact',
  'campaign_unmanaged',
  'ghl_bot_assigned',
  'ghl_bot_assign_failed',
  'ghl_lead_saved',
  'ghl_lead_failed',
  'ghl_demo_sent_saved',
  'ghl_demo_sent_failed',
  'ghl_demo_completed_saved',
  'ghl_demo_completed_failed',
  // A girhouse.com funnel lead asked for a demo in the form
  'funnel_demo_requested',
  // The funnel demo's link went to GHL, which sends it on WhatsApp
  'funnel_demo_sent',
  // A notify-only organization got the positive reply forwarded
  'owner_notified',
  'test_skipped_owner_notification',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

/**
 * Appends an entry to a conversation's log.
 * @param options The event.
 * @param options.conversationId The conversation it belongs to.
 * @param options.type What happened.
 * @param options.payload Details worth keeping.
 * @param options.actorUserId The person who acted, when it was not the automation.
 * @param executor The transaction to write in, when there is one.
 */
export const logEvent = async (
  options: {
    conversationId: string;
    type: EventType;
    payload?: Record<string, unknown>;
    actorUserId?: string | null;
  },
  executor: Executor = db,
) => {
  await executor.insert(conversationEventSchema).values({
    conversationId: options.conversationId,
    type: options.type,
    payload: options.payload ?? {},
    actorUserId: options.actorUserId ?? null,
  });
};

/**
 * Moves a conversation to a new state and logs the change.
 * @param options The change.
 * @param options.conversation The conversation as last read.
 * @param options.state The state to move to.
 * @param options.actorUserId The person who moved it, when it was not the automation.
 * @param executor The transaction to write in, when there is one.
 */
export const setConversationState = async (
  options: { conversation: Conversation; state: ConversationState; actorUserId?: string | null },
  executor: Executor = db,
) => {
  if (options.conversation.state === options.state) {
    return;
  }

  await executor
    .update(conversationSchema)
    .set({ state: options.state })
    .where(eq(conversationSchema.id, options.conversation.id));

  await logEvent(
    {
      conversationId: options.conversation.id,
      type: 'state_changed',
      payload: { from: options.conversation.state, to: options.state },
      actorUserId: options.actorUserId,
    },
    executor,
  );
};

/**
 * Marks the lead Do Not Disturb on GHL too, once, when GHL knows them. GHL is secondary
 * here: the stop already holds, so a failure is logged for a person instead of retried.
 * @param conversation The stopped conversation.
 */
const setGhlDnd = async (conversation: Conversation) => {
  if (!isGhlConfigured()) {
    return;
  }

  // A notify-only organization has nothing to do with GHL
  const settings = await getAutomationSettings(conversation.organizationId);

  if (settings.notifyEmail) {
    return;
  }

  const done = await db.query.conversationEventSchema.findFirst({
    where: and(
      eq(conversationEventSchema.conversationId, conversation.id),
      eq(conversationEventSchema.type, 'ghl_dnd_set'),
    ),
  });

  if (done) {
    return;
  }

  try {
    const contactId =
      conversation.ghlContactId ?? (await findContactByEmail(conversation.leadEmail));

    if (!contactId) {
      return;
    }

    await setContactDnd(contactId);
    await logEvent({
      conversationId: conversation.id,
      type: 'ghl_dnd_set',
      payload: { contactId },
    });
  } catch (error) {
    await logEvent({
      conversationId: conversation.id,
      type: 'ghl_dnd_failed',
      payload: { error: error instanceof Error ? error.message : String(error) },
    });
  }
};

/**
 * Stops all contact with a lead for good: suppressed in the database, blocked on Instantly.
 * Safe to repeat, so a retried job finishes what a failed one started.
 * @param options The call options.
 * @param options.conversation The conversation to stop.
 * @param options.reason Why, for the suppression list.
 * @param options.actorUserId The person who stopped it, when it was not the automation.
 * @throws {Error} When Instantly rejects the blocklist entry.
 */
export const applyStop = async (options: {
  conversation: Conversation;
  reason: string;
  actorUserId?: string | null;
}) => {
  const { conversation } = options;

  await db.transaction(async (tx) => {
    await tx
      .insert(emailSuppressionSchema)
      .values({
        organizationId: conversation.organizationId,
        email: conversation.leadEmail,
        reason: options.reason,
        conversationId: conversation.id,
      })
      .onConflictDoNothing();

    await setConversationState(
      { conversation, state: 'stop', actorUserId: options.actorUserId },
      tx,
    );
    await scheduleNextAction(conversation.id, null, tx);
  });

  if (conversation.isTest) {
    await logEvent({ conversationId: conversation.id, type: 'test_skipped_instantly_blocklist' });

    return;
  }

  const blocked = await db.query.conversationEventSchema.findFirst({
    where: and(
      eq(conversationEventSchema.conversationId, conversation.id),
      eq(conversationEventSchema.type, 'instantly_blocklisted'),
    ),
  });

  if (!blocked) {
    await addToBlocklist(conversation.leadEmail);
    await logEvent({ conversationId: conversation.id, type: 'instantly_blocklisted' });
  }

  await setGhlDnd(conversation);
};

/**
 * Finds the newest lead of an organization with this email.
 * @param options The lookup options.
 * @param options.organizationId The organization the lead must belong to.
 * @param options.email The lower-cased email.
 * @returns The lead, or undefined when no lead search found this address.
 */
const findLeadByEmail = async (options: { organizationId: string; email: string }) => {
  const [lead] = await db
    .select({ id: leadSchema.id, company: leadSchema.company })
    .from(leadSchema)
    .where(
      and(
        eq(leadSchema.organizationId, options.organizationId),
        eq(sql`lower(${leadSchema.email})`, options.email),
      ),
    )
    .orderBy(desc(leadSchema.updatedAt))
    .limit(1);

  return lead;
};

/**
 * Links a reply to the campaign contact and the searched lead with the same address.
 * @param options The lookup options.
 * @param options.campaign The campaign the reply belongs to.
 * @param options.leadEmail The lower-cased lead address.
 * @returns The contact and the lead, each undefined when none matches.
 */
const findReplyLinks = async (options: {
  campaign: typeof campaignSchema.$inferSelect;
  leadEmail: string;
}) => {
  const contact = await db.query.contactSchema.findFirst({
    where: and(
      eq(contactSchema.campaignId, options.campaign.id),
      eq(sql`lower(${contactSchema.email})`, options.leadEmail),
    ),
  });

  const lead = await findLeadByEmail({
    organizationId: options.campaign.organizationId,
    email: options.leadEmail,
  });

  return { contact, lead };
};

/**
 * Stores a reply delivered by the Instantly webhook and queues its processing.
 * The webhook carries no email id, so redeliveries are caught by a hash of the payload.
 * @param webhook The validated webhook payload.
 * @returns What happened to the delivery.
 */
export const receiveInstantlyReply = async (webhook: InstantlyWebhook) => {
  if (!REPLY_EVENTS.has(webhook.event_type) || !webhook.campaign_id || !webhook.lead_email) {
    return { status: 'ignored' as const };
  }

  const campaign = await db.query.campaignSchema.findFirst({
    where: eq(campaignSchema.instantlyCampaignId, webhook.campaign_id),
  });

  if (!campaign) {
    logger.warn(`Ignored a reply for unknown Instantly campaign ${webhook.campaign_id}`);

    return { status: 'ignored' as const };
  }

  const leadEmail = webhook.lead_email.toLowerCase();
  const { contact, lead } = await findReplyLinks({ campaign, leadEmail });
  const receivedAt = new Date(webhook.timestamp);

  const [conversation] = await db
    .insert(conversationSchema)
    .values({
      organizationId: campaign.organizationId,
      userId: campaign.userId,
      campaignId: campaign.id,
      contactId: contact?.id,
      leadId: lead?.id,
      instantlyCampaignId: webhook.campaign_id,
      leadEmail,
      company: contact?.company ?? lead?.company,
      eaccount: webhook.email_account,
      lastInboundAt: receivedAt,
    })
    .onConflictDoUpdate({
      target: [
        conversationSchema.organizationId,
        conversationSchema.instantlyCampaignId,
        conversationSchema.leadEmail,
      ],
      set: { lastInboundAt: receivedAt },
    })
    .returning();

  if (!conversation) {
    throw new Error(`Conversation for ${leadEmail} could not be stored`);
  }

  const bodyText = webhook.reply_text ?? webhook.reply_text_snippet ?? '';

  const [message] = await db
    .insert(inboundMessageSchema)
    .values({
      conversationId: conversation.id,
      dedupeKey: sha256Hex(
        [webhook.event_type, webhook.campaign_id, leadEmail, webhook.timestamp, bodyText].join('|'),
      ),
      eventType: webhook.event_type,
      subject: webhook.reply_subject,
      bodyText,
      receivedAt,
      raw: webhook,
    })
    .onConflictDoNothing()
    .returning();

  if (!message) {
    return { status: 'duplicate' as const };
  }

  await logEvent({
    conversationId: conversation.id,
    type: 'reply_received',
    payload: { inboundMessageId: message.id, eventType: webhook.event_type },
  });

  await enqueue([{ type: 'reply_process', payload: { inboundMessageId: message.id } }]);

  return { status: 'queued' as const, conversationId: conversation.id };
};

/** Marks a reply imported from Instantly: it is classified, never answered. */
export const IMPORTED_EVENT = 'imported';

/**
 * Imports the conversation a lead had on Instantly before the platform answered it, from
 * their latest reply. Only campaigns created here count. The reply is then classified, and
 * an interested lead gets a demo; nothing is written or sent.
 * @param options The call options.
 * @param options.organizationId The organization to import into.
 * @param options.userId The person importing, recorded in the log.
 * @param options.leadEmail The lead's address.
 * @returns The conversation, imported now or already here, or why there is nothing to import.
 * @throws {Error} When Instantly rejects the request, such as over its rate limit.
 */
export const importLeadConversation = async (options: {
  organizationId: string;
  userId: string;
  leadEmail: string;
}) => {
  const leadEmail = options.leadEmail.toLowerCase();
  // The same reply the processing job will read the thread of
  const found = findReplyThread({
    emails: await listLeadEmails(leadEmail),
    knownEmailIds: new Set(),
  });

  if (!found) {
    return { status: 'no_reply' as const };
  }

  const instantlyCampaignId = found.thread.find((email) => email.campaign_id)?.campaign_id;
  const campaign = instantlyCampaignId
    ? await db.query.campaignSchema.findFirst({
        where: and(
          eq(campaignSchema.organizationId, options.organizationId),
          eq(campaignSchema.instantlyCampaignId, instantlyCampaignId),
        ),
      })
    : undefined;

  if (!campaign || !instantlyCampaignId) {
    return { status: 'other_campaign' as const };
  }

  const existing = await db.query.conversationSchema.findFirst({
    where: and(
      eq(conversationSchema.organizationId, options.organizationId),
      eq(conversationSchema.instantlyCampaignId, instantlyCampaignId),
      eq(conversationSchema.leadEmail, leadEmail),
    ),
  });

  if (existing) {
    return { status: 'existing' as const, conversationId: existing.id };
  }

  const { contact, lead } = await findReplyLinks({ campaign, leadEmail });
  const receivedAt = emailTimestamp(found.reply) ?? new Date();

  const stored = await db.transaction(async (tx) => {
    const [conversation] = await tx
      .insert(conversationSchema)
      .values({
        organizationId: campaign.organizationId,
        userId: campaign.userId,
        campaignId: campaign.id,
        contactId: contact?.id,
        leadId: lead?.id,
        instantlyCampaignId,
        leadEmail,
        company: contact?.company ?? lead?.company,
        eaccount: found.reply.eaccount,
        lastInboundAt: receivedAt,
      })
      .returning();

    if (!conversation) {
      throw new Error(`Conversation for ${leadEmail} could not be stored`);
    }

    const [message] = await tx
      .insert(inboundMessageSchema)
      .values({
        conversationId: conversation.id,
        dedupeKey: `import:${found.reply.id}`,
        instantlyEmailId: found.reply.id,
        eventType: IMPORTED_EVENT,
        subject: found.reply.subject,
        bodyText: emailText(found.reply),
        receivedAt,
        raw: found.reply,
      })
      .returning();

    if (!message) {
      throw new Error(`Reply ${found.reply.id} could not be stored`);
    }

    await logEvent(
      {
        conversationId: conversation.id,
        type: 'reply_imported',
        payload: { inboundMessageId: message.id },
        actorUserId: options.userId,
      },
      tx,
    );

    return { conversationId: conversation.id, inboundMessageId: message.id };
  });

  await enqueue([
    { type: 'reply_process', payload: { inboundMessageId: stored.inboundMessageId } },
  ]);

  return { status: 'imported' as const, conversationId: stored.conversationId };
};

/**
 * Lists the organization's campaigns that received at least one reply, newest first, to
 * filter the replies list by.
 * @param organizationId The organization.
 * @returns The campaigns' ids and names.
 */
export const listReplyCampaigns = (organizationId: string) =>
  db
    .selectDistinct({
      id: campaignSchema.id,
      name: campaignSchema.name,
      createdAt: campaignSchema.createdAt,
    })
    .from(campaignSchema)
    .innerJoin(conversationSchema, eq(conversationSchema.campaignId, campaignSchema.id))
    .where(eq(campaignSchema.organizationId, organizationId))
    .orderBy(desc(campaignSchema.createdAt));

/** How many conversations a page of the dashboard list shows. */
export const CONVERSATIONS_PAGE_SIZE = 25;

/**
 * The category of a conversation's latest reply, null while that reply is not classified.
 * @param conversationId The conversation id column to correlate on.
 * @returns The SQL expression.
 */
const latestCategorySql = (conversationId: SQLWrapper) =>
  sql<ReplyCategory | null>`(
    select ${replyClassificationSchema.category}
    from ${inboundMessageSchema}
    left join ${replyClassificationSchema}
      on ${replyClassificationSchema.inboundMessageId} = ${inboundMessageSchema.id}
    where ${inboundMessageSchema.conversationId} = ${conversationId}
    order by ${inboundMessageSchema.receivedAt} desc
    limit 1
  )`;

/**
 * Builds the condition a conversation meets to show a status in the replies list.
 * @param status The status to match.
 * @returns The SQL condition.
 */
const replyStatusSql = (status: ClassifiedReplyStatus) => {
  const latestCategory = latestCategorySql(conversationSchema.id);

  return or(
    inArray(
      latestCategory,
      categoriesShowing({ status, categories: replyCategoryEnum.enumValues }),
    ),
    // Same rules as `toReplyStatus`: a stop caught before any classification, and a funnel lead
    and(
      status === 'not_interested'
        ? eq(conversationSchema.state, 'stop')
        : inArray(conversationSchema.state, [...DEMO_REQUESTED_STATES]),
      sql`${latestCategory} is null`,
    ),
  );
};

/**
 * Lists a page of an organization's conversations, latest reply first, with the lead's name
 * and the status shown for them.
 * @param options The call options.
 * @param options.organizationId The organization to list.
 * @param options.status Only conversations showing this status, when given.
 * @param options.search Words the lead's email, company, first or last name must all contain.
 * @param options.answered Only conversations we did (true) or did not (false) reply to, when given.
 * @param options.campaignIds Only conversations of these campaigns, when not empty.
 * @param options.page The 1-based page to read.
 * @returns The page of conversations and how many match in all.
 */
export const listConversations = async (options: {
  organizationId: string;
  status?: ClassifiedReplyStatus;
  search?: string;
  answered?: boolean;
  campaignIds?: string[];
  page: number;
}) => {
  const terms = splitSearchTerms(options.search ?? '');
  const firstName = sql<
    string | null
  >`coalesce(${contactSchema.firstName}, ${leadSchema.firstName})`;
  const lastName = sql<string | null>`coalesce(${contactSchema.lastName}, ${leadSchema.lastName})`;
  const searchable = sql`translate(lower(concat_ws(' ', ${conversationSchema.leadEmail}, ${conversationSchema.company}, ${firstName}, ${lastName})), ${ACCENTED_LETTERS}, ${PLAIN_LETTERS})`;

  const where = and(
    eq(conversationSchema.organizationId, options.organizationId),
    options.status ? replyStatusSql(options.status) : undefined,
    options.answered === true ? isNotNull(conversationSchema.lastOutboundAt) : undefined,
    options.answered === false ? isNull(conversationSchema.lastOutboundAt) : undefined,
    options.campaignIds?.length
      ? inArray(conversationSchema.campaignId, options.campaignIds)
      : undefined,
    // Every word must appear somewhere, in any order and ignoring accents, so
    // "gino trattoria" finds "Trattoria da Gino" and "caffe" finds "Caffè"
    ...terms.map((term) => sql`${searchable} like ${toLikePattern(term)}`),
  );

  const rows = await db
    .select({
      conversation: conversationSchema,
      firstName,
      lastName,
      category: latestCategorySql(conversationSchema.id),
      total: sql<number>`count(*) over ()`.mapWith(Number),
    })
    .from(conversationSchema)
    .leftJoin(contactSchema, eq(contactSchema.id, conversationSchema.contactId))
    .leftJoin(leadSchema, eq(leadSchema.id, conversationSchema.leadId))
    .where(where)
    // A conversation with no reply yet (e.g. a demo) sorts by when it was added, not on top
    .orderBy(
      desc(sql`coalesce(${conversationSchema.lastInboundAt}, ${conversationSchema.createdAt})`),
      desc(conversationSchema.id),
    )
    .limit(CONVERSATIONS_PAGE_SIZE)
    .offset((options.page - 1) * CONVERSATIONS_PAGE_SIZE);

  return {
    conversations: rows.map((row) => ({
      ...row.conversation,
      leadName: [row.firstName, row.lastName].filter(Boolean).join(' ') || null,
      status: toReplyStatus(row.conversation.state, row.category),
    })),
    total: rows[0]?.total ?? 0,
  };
};

/**
 * Counts the reply jobs of a conversation, and the version B of its demo, still waiting
 * for the worker.
 * @param conversationId The conversation to check.
 * @returns How many are queued or running.
 */
const countPendingJobs = async (conversationId: string) => {
  const messageIds = db
    .select({ id: sql`${inboundMessageSchema.id}::text` })
    .from(inboundMessageSchema)
    .where(eq(inboundMessageSchema.conversationId, conversationId));

  const emailIds = db
    .select({ id: sql`${outboundEmailSchema.id}::text` })
    .from(outboundEmailSchema)
    .where(eq(outboundEmailSchema.conversationId, conversationId));

  const demoIds = db
    .select({ id: sql`${demoSchema.id}::text` })
    .from(demoSchema)
    .where(eq(demoSchema.conversationId, conversationId));

  const [row] = await db
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(jobSchema)
    .where(
      and(
        inArray(jobSchema.status, ['queued', 'running']),
        // A send waiting for its time is shown on the email, not as work in progress
        lte(jobSchema.runAfter, sql`now()`),
        or(
          and(
            inArray(jobSchema.type, ['reply_process', 'reply_write']),
            inArray(sql`${jobSchema.payload}->>'inboundMessageId'`, messageIds),
          ),
          and(
            eq(jobSchema.type, 'reply_send'),
            inArray(sql`${jobSchema.payload}->>'outboundEmailId'`, emailIds),
          ),
          // The open page drives it, and refreshes the demo card once it is voiced
          and(
            eq(jobSchema.type, 'demo_vsl'),
            inArray(sql`${jobSchema.payload}->>'demoId'`, demoIds),
          ),
        ),
      ),
    );

  return row?.count ?? 0;
};

/**
 * Reads a conversation of the organization.
 * @param options The call options.
 * @param options.organizationId The organization it must belong to.
 * @param options.conversationId The conversation to read.
 * @returns The conversation, or undefined when it is not the organization's.
 */
const findConversation = async (options: { organizationId: string; conversationId: string }) =>
  await db.query.conversationSchema.findFirst({
    where: and(
      eq(conversationSchema.id, options.conversationId),
      eq(conversationSchema.organizationId, options.organizationId),
    ),
  });

/**
 * Reads where a conversation stands, for the page that polls it.
 * @param options The call options.
 * @param options.organizationId The organization it must belong to.
 * @param options.conversationId The conversation to read.
 * @returns The state and pending work, or null when it is not the organization's.
 */
export const getConversationStatus = async (options: {
  organizationId: string;
  conversationId: string;
}) => {
  const conversation = await findConversation(options);

  if (!conversation) {
    return null;
  }

  const [latest] = await db
    .select({ category: replyClassificationSchema.category })
    .from(inboundMessageSchema)
    .leftJoin(
      replyClassificationSchema,
      eq(replyClassificationSchema.inboundMessageId, inboundMessageSchema.id),
    )
    .where(eq(inboundMessageSchema.conversationId, conversation.id))
    .orderBy(desc(inboundMessageSchema.receivedAt))
    .limit(1);

  return {
    state: conversation.state,
    status: toReplyStatus(conversation.state, latest?.category ?? null),
    updatedAt: conversation.updatedAt.toISOString(),
    pendingJobs: await countPendingJobs(conversation.id),
  };
};

/**
 * Reads a conversation with its replies, their classifications and its log.
 * @param options The call options.
 * @param options.organizationId The organization it must belong to.
 * @param options.conversationId The conversation to read.
 * @returns The detail, or null when it is not the organization's.
 */
export const getConversationDetail = async (options: {
  organizationId: string;
  conversationId: string;
}) => {
  const conversation = await findConversation(options);

  if (!conversation) {
    return null;
  }

  // Every part hangs off the conversation alone, so they load together
  const [messages, events, outbound, whatsappHandoff, whatsappMessages, pendingJobs] =
    await Promise.all([
      db
        .select({
          message: inboundMessageSchema,
          classification: replyClassificationSchema,
          objection: { id: objectionSchema.id, title: objectionSchema.title },
        })
        .from(inboundMessageSchema)
        .leftJoin(
          replyClassificationSchema,
          eq(replyClassificationSchema.inboundMessageId, inboundMessageSchema.id),
        )
        .leftJoin(objectionSchema, eq(objectionSchema.id, replyClassificationSchema.objectionId))
        .where(eq(inboundMessageSchema.conversationId, conversation.id))
        .orderBy(inboundMessageSchema.receivedAt),
      db
        .select({ event: conversationEventSchema, actorName: userSchema.name })
        .from(conversationEventSchema)
        .leftJoin(userSchema, eq(userSchema.id, conversationEventSchema.actorUserId))
        .where(eq(conversationEventSchema.conversationId, conversation.id))
        .orderBy(desc(conversationEventSchema.createdAt))
        .limit(200),
      db
        .select()
        .from(outboundEmailSchema)
        .where(eq(outboundEmailSchema.conversationId, conversation.id))
        .orderBy(outboundEmailSchema.createdAt),
      db.query.whatsappHandoffSchema.findFirst({
        where: eq(whatsappHandoffSchema.conversationId, conversation.id),
      }),
      db
        .select()
        .from(whatsappMessageSchema)
        .where(eq(whatsappMessageSchema.conversationId, conversation.id))
        .orderBy(whatsappMessageSchema.receivedAt),
      countPendingJobs(conversation.id),
    ]);

  // Read after the platform's own emails, so the ones it sent are not shown twice
  const instantlyEmails = await listInstantlyEmails({
    conversation,
    ownEmailIds: new Set(outbound.flatMap((email) => email.instantlyEmailId ?? [])),
  });

  return {
    conversation,
    status: toReplyStatus(conversation.state, messages.at(-1)?.classification?.category ?? null),
    messages,
    outbound,
    instantlyEmails,
    events,
    whatsappHandoff: whatsappHandoff ?? null,
    whatsappMessages,
    pendingJobs,
  };
};

/**
 * Replaces the category of a reply with one a person chose. When it is the latest
 * reply, the conversation moves to the state that category leads to.
 * @param options The call options.
 * @param options.organizationId The organization the reply must belong to.
 * @param options.userId The person overriding, recorded in the log.
 * @param options.classificationId The classification to change.
 * @param options.category The category the person chose.
 * @returns The updated classification, or null when it is not the organization's.
 * @throws {Error} When the lead must be blocked and Instantly rejects it.
 */
export const overrideClassification = async (options: {
  organizationId: string;
  userId: string;
  classificationId: string;
  category: ReplyCategory;
}) => {
  const [row] = await db
    .select({
      classification: replyClassificationSchema,
      message: inboundMessageSchema,
      conversation: conversationSchema,
    })
    .from(replyClassificationSchema)
    .innerJoin(
      inboundMessageSchema,
      eq(inboundMessageSchema.id, replyClassificationSchema.inboundMessageId),
    )
    .innerJoin(conversationSchema, eq(conversationSchema.id, inboundMessageSchema.conversationId))
    .where(
      and(
        eq(replyClassificationSchema.id, options.classificationId),
        eq(conversationSchema.organizationId, options.organizationId),
      ),
    );

  if (!row) {
    return null;
  }

  const { classification, conversation } = row;
  const previous = classification.category;

  // Keep the count of negative replies true to the corrected categories
  const negativeDelta =
    Number(options.category === 'not_interested') - Number(previous === 'not_interested');

  const [updated] = await db
    .update(replyClassificationSchema)
    .set({ category: options.category, source: 'manual', confidence: 1 })
    .where(eq(replyClassificationSchema.id, classification.id))
    .returning();

  await db
    .update(conversationSchema)
    .set({ negativeReplyCount: sql`${conversationSchema.negativeReplyCount} + ${negativeDelta}` })
    .where(eq(conversationSchema.id, conversation.id));

  await logEvent({
    conversationId: conversation.id,
    type: 'classification_overridden',
    payload: { inboundMessageId: row.message.id, from: previous, to: options.category },
    actorUserId: options.userId,
  });

  const [latest] = await db
    .select({ id: inboundMessageSchema.id })
    .from(inboundMessageSchema)
    .where(eq(inboundMessageSchema.conversationId, conversation.id))
    .orderBy(desc(inboundMessageSchema.receivedAt))
    .limit(1);

  // An older reply no longer decides where the conversation stands, and a stop
  // is permanent: the lead is suppressed and blocked whatever the correction
  if (latest?.id !== row.message.id || conversation.state === 'stop') {
    return updated;
  }

  const state = decideState({
    category: options.category,
    confidence: 1,
    threshold: 0,
    hasReferral: Boolean(classification.referral),
  });

  await (state === 'stop'
    ? applyStop({ conversation, reason: 'manual_override', actorUserId: options.userId })
    : setConversationState({ conversation, state, actorUserId: options.userId }));

  // The draft answered the old category: it is written again for the new one
  await db
    .delete(outboundEmailSchema)
    .where(
      and(
        eq(outboundEmailSchema.inboundMessageId, row.message.id),
        eq(outboundEmailSchema.status, 'draft'),
      ),
    );

  if (
    needsAnswer({
      category: options.category,
      state,
      hasReferral: Boolean(classification.referral),
    })
  ) {
    await enqueue([{ type: 'reply_write', payload: { inboundMessageId: row.message.id } }]);
  }

  return updated;
};

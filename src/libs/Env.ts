import { createEnv } from '@t3-oss/env-nextjs';
import * as z from 'zod';

export const Env = createEnv({
  server: {
    ARCJET_KEY: z.string().startsWith('ajkey_').optional(),
    DATABASE_URL: z.string().min(1),
    // Signs every session cookie: rotating it logs everyone out
    BETTER_AUTH_SECRET: z.string().min(32).optional(),
    BETTER_AUTH_URL: z.string().optional(),
    // Optional like `ARCJET_KEY`, so builds and tests run without secrets.
    // Each service asserts its own key at call time, see `src/services/`.
    PARALLEL_API_KEY: z.string().min(1).optional(),
    ANTHROPIC_API_KEY: z.string().startsWith('sk-ant-').optional(),
    OPENAI_API_KEY: z.string().startsWith('sk-').optional(),
    INSTANTLY_API_KEY: z.string().min(1).optional(),
    // Instantly does not sign its webhooks, so the URL carries this shared secret
    INSTANTLY_WEBHOOK_SECRET: z.string().min(16).optional(),
    // Private integration token of the Girhouse location, and the calendar the calls are booked on:
    // optional, the location's active calendar is used when it is unset or deleted
    GHL_API_TOKEN: z.string().min(1).optional(),
    GHL_LOCATION_ID: z.string().min(1).optional(),
    GHL_CALENDAR_ID: z.string().min(1).optional(),
    // The setting pipeline: the stage replied leads land in, and the "call booked" stage
    GHL_PIPELINE_ID: z.string().min(1).optional(),
    GHL_PIPELINE_NEW_LEAD_STAGE_ID: z.string().min(1).optional(),
    GHL_PIPELINE_STAGE_ID: z.string().min(1).optional(),
    // The opportunity's "Demo Inviata" checkbox, ticked when the demo email is sent
    GHL_OPPORTUNITY_DEMO_SENT_FIELD_ID: z.string().min(1).optional(),
    // The opportunity's "Demo vista completamente" checkbox, ticked when the lead watches it all
    GHL_OPPORTUNITY_DEMO_COMPLETED_FIELD_ID: z.string().min(1).optional(),
    GHL_WEBHOOK_SECRET: z.string().min(16).optional(),
    // GHL inbound webhooks that Instantly events are relayed to, so leads of notify-only
    // organizations never reach GHL: every reply, and leads marked interested
    GHL_REPLY_HOOK_URL: z.url().optional(),
    GHL_INTERESTED_HOOK_URL: z.url().optional(),
    // girhouse.com sends it to ask for a funnel lead's demo; unset, the funnel endpoint is off
    FUNNEL_SECRET: z.string().min(16).optional(),
    // The organization funnel demos belong to; unset, the one that made the latest demo
    FUNNEL_ORGANIZATION_ID: z.string().min(1).optional(),
    // Kie AI: makes Gigi's videos (`scripts/generate-gigi-video.ts`) and the photos of version B demos
    KIE_API_KEY: z.string().min(1).optional(),
    // Gemini API: Gigi's voice in version B demos
    GEMINI_API_KEY: z.string().min(1).optional(),
    // ElevenLabs: Gianmarco's cloned voice, for the demos he narrates
    ELEVENLABS_API_KEY: z.string().min(1).optional(),
    ELEVENLABS_VOICE_ID: z.string().min(1).optional(),
    // The "Girhouse Bot" ClickUp user, who writes to the team when a demo has a problem
    CLICKUP_BOT_TOKEN: z.string().min(1).optional(),
    // The ClickUp user who gets those messages: Gianmarco, unless set
    CLICKUP_ALERT_USER_ID: z.string().min(1).default('48305099'),
    APIFY_API_TOKEN: z.string().min(1).optional(),
    PROSPEO_API_KEY: z.string().min(1).optional(),
    MILLIONVERIFIER_API_KEY: z.string().min(1).optional(),
    // Second opinion on addresses MillionVerifier cannot settle; skipped when unset
    REOON_API_KEY: z.string().min(1).optional(),
    GOOGLE_MAPS_API_KEY: z.string().min(1).optional(),
    // The domain that serves demos alone, e.g. `https://demo.girhouse.com`; unset, they stay under the app URL
    DEMO_URL: z.url().optional(),
    JOBS_SECRET: z.string().min(16).optional(),
    // Set on Vercel, which sends it as a bearer token on every cron call
    CRON_SECRET: z.string().min(16).optional(),
    // Upstash Redis that caches dashboard queries; unset, every query reads the database
    UPSTASH_KV_REST_API_URL: z.url().optional(),
    UPSTASH_KV_REST_API_TOKEN: z.string().min(1).optional(),
  },
  client: {
    NEXT_PUBLIC_APP_URL: z.string().optional(),
    NEXT_PUBLIC_LOGGING_LEVEL: z
      .enum(['error', 'info', 'debug', 'warning', 'trace', 'fatal'])
      .default('info'),
    NEXT_PUBLIC_BETTER_STACK_SOURCE_TOKEN: z.string().optional(),
    NEXT_PUBLIC_BETTER_STACK_INGESTING_HOST: z.string().optional(),
    NEXT_PUBLIC_POSTHOG_KEY: z.string().optional(),
    NEXT_PUBLIC_POSTHOG_HOST: z.string().optional(),
  },
  shared: {
    NODE_ENV: z.enum(['test', 'development', 'production']).optional(),
  },
  // You need to destructure all the keys manually
  runtimeEnv: {
    ARCJET_KEY: process.env.ARCJET_KEY,
    DATABASE_URL: process.env.DATABASE_URL,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    PARALLEL_API_KEY: process.env.PARALLEL_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    INSTANTLY_API_KEY: process.env.INSTANTLY_API_KEY,
    INSTANTLY_WEBHOOK_SECRET: process.env.INSTANTLY_WEBHOOK_SECRET,
    GHL_API_TOKEN: process.env.GHL_API_TOKEN,
    GHL_LOCATION_ID: process.env.GHL_LOCATION_ID,
    GHL_CALENDAR_ID: process.env.GHL_CALENDAR_ID,
    GHL_PIPELINE_ID: process.env.GHL_PIPELINE_ID,
    GHL_PIPELINE_NEW_LEAD_STAGE_ID: process.env.GHL_PIPELINE_NEW_LEAD_STAGE_ID,
    GHL_PIPELINE_STAGE_ID: process.env.GHL_PIPELINE_STAGE_ID,
    GHL_OPPORTUNITY_DEMO_SENT_FIELD_ID: process.env.GHL_OPPORTUNITY_DEMO_SENT_FIELD_ID,
    GHL_OPPORTUNITY_DEMO_COMPLETED_FIELD_ID: process.env.GHL_OPPORTUNITY_DEMO_COMPLETED_FIELD_ID,
    GHL_WEBHOOK_SECRET: process.env.GHL_WEBHOOK_SECRET,
    GHL_REPLY_HOOK_URL: process.env.GHL_REPLY_HOOK_URL,
    GHL_INTERESTED_HOOK_URL: process.env.GHL_INTERESTED_HOOK_URL,
    FUNNEL_SECRET: process.env.FUNNEL_SECRET,
    FUNNEL_ORGANIZATION_ID: process.env.FUNNEL_ORGANIZATION_ID,
    KIE_API_KEY: process.env.KIE_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    ELEVENLABS_API_KEY: process.env.ELEVENLABS_API_KEY,
    ELEVENLABS_VOICE_ID: process.env.ELEVENLABS_VOICE_ID,
    CLICKUP_BOT_TOKEN: process.env.CLICKUP_BOT_TOKEN,
    CLICKUP_ALERT_USER_ID: process.env.CLICKUP_ALERT_USER_ID,
    APIFY_API_TOKEN: process.env.APIFY_API_TOKEN,
    PROSPEO_API_KEY: process.env.PROSPEO_API_KEY,
    MILLIONVERIFIER_API_KEY: process.env.MILLIONVERIFIER_API_KEY,
    REOON_API_KEY: process.env.REOON_API_KEY,
    GOOGLE_MAPS_API_KEY: process.env.GOOGLE_MAPS_API_KEY,
    DEMO_URL: process.env.DEMO_URL,
    JOBS_SECRET: process.env.JOBS_SECRET,
    CRON_SECRET: process.env.CRON_SECRET,
    UPSTASH_KV_REST_API_URL: process.env.UPSTASH_KV_REST_API_URL,
    UPSTASH_KV_REST_API_TOKEN: process.env.UPSTASH_KV_REST_API_TOKEN,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    NEXT_PUBLIC_LOGGING_LEVEL: process.env.NEXT_PUBLIC_LOGGING_LEVEL,
    NEXT_PUBLIC_BETTER_STACK_SOURCE_TOKEN: process.env.NEXT_PUBLIC_BETTER_STACK_SOURCE_TOKEN,
    NEXT_PUBLIC_BETTER_STACK_INGESTING_HOST: process.env.NEXT_PUBLIC_BETTER_STACK_INGESTING_HOST,
    NEXT_PUBLIC_POSTHOG_KEY: process.env.NEXT_PUBLIC_POSTHOG_KEY,
    NEXT_PUBLIC_POSTHOG_HOST: process.env.NEXT_PUBLIC_POSTHOG_HOST,
    NODE_ENV: process.env.NODE_ENV,
  },
});

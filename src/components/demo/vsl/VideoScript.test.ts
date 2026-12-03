import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';
import messages from '@/locales/it.json';
import type { DemoSnapshot } from '@/models/Schema';
import { toSpokenText } from '@/utils/GigiVoice';
import type { VideoOffer } from './DiyCosts';
import { firstYearSaving, newVideoOffer, videoOfferOf } from './DiyCosts';
import type { VideoLine } from './VideoScript';
import {
  buildVideoScenes,
  findBannedWords,
  VIDEO_CLOSING,
  VIDEO_CLOSINGS,
  videoClosingOf,
  videoLineMarkup,
  videoLinesToVoice,
} from './VideoScript';
import { vslLineValues, vslSceneMinimumMs } from './VslScript';

const data: DemoSnapshot = {
  version: 3,
  company: 'Studio Rossi',
  city: 'Treviso',
  address: null,
  phone: null,
  category: 'Nutrizionista',
  categories: [],
  openingHours: [],
  website: null,
  placeId: null,
  rating: null,
  reviewsCount: null,
  logoUrl: null,
  primaryColor: '#24336b',
  landing: {
    headline: 'Nutrizionista a Treviso',
    subheadline: 'Visite su appuntamento',
    about: null,
    ctaLabel: 'Prenota',
    services: [{ name: 'Visita', description: null }],
  },
  chat: {
    customerName: 'Luca',
    service: null,
    note: null,
    messages: [
      { from: 'customer', text: 'Buongiorno', options: [] },
      { from: 'business', text: 'Buongiorno Luca', options: [] },
      { from: 'customer', text: 'Martedì', options: [] },
    ],
  },
};

const offer: VideoOffer = { price: 97, firstPrice: 47, listPrice: 97 };

const scenes = buildVideoScenes({ data, closing: 'both', offer });

const t = createTranslator({ locale: 'it', messages, namespace: 'DemoPage' });

const values = vslLineValues({
  company: 'Studio Rossi',
  customer: 'Luca',
  reviews: { source: 'Google', rating: null, count: null },
  offer,
  slots: 10,
});

const fixedLine = (line: VideoLine) =>
  videoLineMarkup({
    line,
    vsl: { lines: {} },
    translate: (key) => t.markup(key, values),
  });

const allLines = VIDEO_CLOSINGS.flatMap((closing) =>
  videoLinesToVoice(buildVideoScenes({ data, closing, offer }), closing),
);

describe('VideoScript', () => {
  describe('Scenes', () => {
    it('walks the four stretches of the path in order', () => {
      expect(scenes.flatMap((scene) => (scene.kind === 'loss' ? [scene.loss] : []))).toStrictEqual([
        'not_found',
        'not_chosen',
        'lost',
        'social',
        'not_back',
      ]);
    });

    it('shows what can be done alone right before the offer', () => {
      const kinds = scenes.map((scene) => scene.kind);

      expect(kinds.slice(kinds.indexOf('diy'), kinds.indexOf('offer'))).toStrictEqual([
        'diy',
        'diy',
        'diy',
      ]);
    });

    it('plays the trust clip right before what can be done alone', () => {
      const kinds = scenes.map((scene) => scene.kind);

      expect(kinds[kinds.indexOf('diy') - 1]).toBe('trust');
    });

    it('ends on the closing of the demo', () => {
      expect(scenes.at(-1)).toMatchObject({ kind: 'closing', closing: 'both', step: 6 });
    });

    it('says the first month for an offer that discounts it', () => {
      expect(
        buildVideoScenes({ data, closing: 'call', offer }).map((scene) => scene.line),
      ).toContain('video_line_offer_price_direct');
    });

    it('strikes the full price for an offer with no first-month discount', () => {
      const struck = { price: 147, firstPrice: 147, listPrice: 197 };

      expect(
        buildVideoScenes({ data, closing: 'call', offer: struck }).map((scene) => scene.line),
      ).toContain('video_line_offer_price_call');
    });

    it('waits for the review request to play', () => {
      const request = scenes.find((scene) => scene.kind === 'review_request');

      expect(
        request && vslSceneMinimumMs({ scene: request, previous: undefined, reminderMessages: 0 }),
      ).toBe(5400);
    });
  });

  describe('Lines', () => {
    it('leaves the trust clip out of the lines to voice', () => {
      expect(allLines).not.toContain('video_line_trust');
    });

    it('skips the booking lines of a video that only sells', () => {
      expect(
        videoLinesToVoice(buildVideoScenes({ data, closing: 'purchase', offer }), 'purchase'),
      ).not.toContain('video_line_booking_phone');
    });

    it('says the line the AI wrote, with its highlights as marks', () => {
      expect(
        videoLineMarkup({
          line: 'video_line_google',
          vsl: { lines: { video_line_google: 'Su <hl>Google</hl>' } },
          translate: () => 'fixed',
        }),
      ).toBe('Su <mark>Google</mark>');
    });

    it('says the fixed offer whatever the AI wrote', () => {
      expect(
        videoLineMarkup({
          line: 'video_line_offer_guarantee',
          vsl: { lines: { video_line_offer_guarantee: 'Costa poco' } },
          translate: () => 'fixed',
        }),
      ).toBe('fixed');
    });

    it('states the guarantee in the words of the plan', () => {
      expect(toSpokenText(fixedLine('video_line_offer_guarantee'))).toContain(
        'Se entro 30 giorni non ti piace, ti ridiamo tutti i soldi senza farti nessuna domanda',
      );
    });

    it('keeps the words to avoid out of every fixed line but the paid tool', () => {
      // The owner asked to name the management tool one can subscribe to instead
      const lines = Object.fromEntries(
        allLines
          .filter((line) => line !== 'video_line_diy_or_us')
          .map((line) => [line, fixedLine(line)]),
      );

      expect(findBannedWords(lines)).toStrictEqual([]);
    });
  });

  describe('Words to avoid', () => {
    it('finds the jargon the customer should not hear', () => {
      expect(findBannedWords({ a: 'Il tuo CRM e le automazioni, con la AI' })).toStrictEqual([
        'CRM',
        'automazioni',
        'AI',
      ]);
    });

    it('keeps the Italian preposition "ai" out of the words found', () => {
      expect(findBannedWords({ a: 'Parla ai clienti' })).toStrictEqual([]);
    });
  });

  describe('Closing', () => {
    it('ends every new video on booking the call', () => {
      expect(VIDEO_CLOSING).toBe('call');
    });

    it('ends a video written with its offer on the call', () => {
      expect(videoClosingOf({ closing: 'call', offer: { price: 147, listPrice: 197 } })).toBe(
        'call',
      );
    });

    it('keeps an older video on buying now with the call as a second choice', () => {
      expect(videoClosingOf({ closing: 'purchase' })).toBe('both');
    });

    it('gives version B no closing', () => {
      expect(videoClosingOf({})).toBeUndefined();
    });
  });

  describe('First year saving', () => {
    it('sets everything done alone against the first year with Girhouse', () => {
      expect(firstYearSaving({ price: 97, firstPrice: 47 })).toStrictEqual({
        alone: 4450,
        withUs: 1114,
        saving: 3300,
      });
    });

    it('counts twelve full months when the first has no discount', () => {
      expect(firstYearSaving({ price: 147, firstPrice: 147 })).toStrictEqual({
        alone: 4450,
        withUs: 1764,
        saving: 2600,
      });
    });
  });

  describe('Offer', () => {
    it('keeps an older video on 97 with the first month at 47', () => {
      expect(videoOfferOf({})).toStrictEqual({ price: 97, firstPrice: 47, listPrice: 97 });
    });

    it('strikes the full price to the stored one with no first-month discount', () => {
      expect(videoOfferOf({ offer: { price: 147, listPrice: 197 } })).toStrictEqual({
        price: 147,
        listPrice: 197,
        firstPrice: 147,
      });
    });

    it('stores a new video at the monthly price with the first month 50 less', () => {
      const stored = newVideoOffer(97);

      expect(videoOfferOf({ offer: stored })).toStrictEqual({
        price: 97,
        firstPrice: 47,
        listPrice: 97,
      });
    });
  });
});

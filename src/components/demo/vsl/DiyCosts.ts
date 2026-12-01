/** The basics Gigi says one could set up alone, in the order he names them. */
export type DiyKey = 'seo' | 'analytics' | 'blog' | 'console' | 'profile' | 'consistent' | 'tool';

/** What each basic costs done alone, in euros: once, or each month. */
export const DIY_COSTS: Record<DiyKey, { once?: number; monthly?: number }> = {
  seo: { once: 1000 },
  analytics: { once: 200 },
  blog: { monthly: 150 },
  console: { once: 100 },
  profile: { once: 150 },
  consistent: {},
  tool: { monthly: 100 },
};

/**
 * What a video offers. Older videos, written before the price was stored with them, sell
 * 97 € a month with the first month at 47 €, bought from the page; newer ones strike the
 * full price to the monthly one and end on the call.
 */
export type VideoOffer = { price: number; firstPrice: number; listPrice: number };

/** The offer of the videos written before it was stored with each one. */
const LEGACY_OFFER: VideoOffer = { price: 97, firstPrice: 47, listPrice: 97 };

/**
 * Reads what a video offers.
 * @param vsl The demo's script, if it has one.
 * @returns The offer.
 */
export const videoOfferOf = (vsl: { offer?: { price: number; listPrice: number } } | null) =>
  vsl?.offer ? { ...vsl.offer, firstPrice: vsl.offer.price } : LEGACY_OFFER;

/**
 * Works out the first year: everything done alone against twelve months of Girhouse.
 * @param offer The price of the first month and of the others.
 * @returns Both totals and what the business keeps, rounded down to the hundred.
 */
export const firstYearSaving = (offer: Pick<VideoOffer, 'price' | 'firstPrice'>) => {
  const costs = Object.values(DIY_COSTS);
  const alone =
    costs.reduce((sum, cost) => sum + (cost.once ?? 0), 0) +
    12 * costs.reduce((sum, cost) => sum + (cost.monthly ?? 0), 0);
  const withUs = offer.firstPrice + 11 * offer.price;

  return { alone, withUs, saving: Math.floor((alone - withUs) / 100) * 100 };
};

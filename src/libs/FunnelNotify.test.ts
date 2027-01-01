import { describe, expect, it } from 'vitest';
import { funnelReadyTag, senderTagChanges } from './FunnelNotify';

describe(funnelReadyTag, () => {
  it('names the tag of a funnel in lower case', () => {
    expect(funnelReadyTag('F3')).toBe('demo-f3-pronta');
  });
});

describe(senderTagChanges, () => {
  it('adds the number to a contact without one', () => {
    expect(senderTagChanges(['demo-f3'], '+393331234567')).toStrictEqual({
      remove: [],
      add: ['wa: +393331234567'],
    });
  });

  it('replaces another number', () => {
    expect(senderTagChanges(['wa: +393337654321', 'demo-f3'], '+393331234567')).toStrictEqual({
      remove: ['wa: +393337654321'],
      add: ['wa: +393331234567'],
    });
  });

  it('leaves a contact already on the number as it is', () => {
    expect(senderTagChanges(['wa: +393331234567'], '+393331234567')).toStrictEqual({
      remove: [],
      add: [],
    });
  });
});

/** Pure-logic tests for the CRM map feature: phone merging and the Instagram profile parser. */
import { describe, expect, it } from 'vitest';
import { mergePhones, normalisePhone, phoneKey } from '@/crm/modules/retailers/phones.js';
import {
  decodeEntities,
  normaliseHandle,
  parseInstagramHtml,
} from '@/crm/modules/preview/instagram.js';

describe('crm phones', () => {
  it('collapses the usual spellings of one Indian number', () => {
    for (const raw of ['9826220716', '098262 20716', '+91 98262 20716', '91-98262-20716']) {
      expect(phoneKey(raw)).toBe('9826220716');
      expect(normalisePhone(raw)).toBe('9826220716');
    }
  });

  it('keeps landlines with an STD code as digits', () => {
    expect(normalisePhone('0731 494 9494')).toBe('7314949494');
    expect(normalisePhone('0731-2543210')).toBe('7312543210');
  });

  it('merges new numbers, skips duplicates and fills a missing label', () => {
    const at = '2026-12-23T10:00:00.000Z';
    const first = mergePhones([], [{ number: '098262 20716', label: null, source: 'google' }], at);
    expect(first.phones).toHaveLength(1);
    expect(first.phones[0]!.number).toBe('9826220716');

    const second = mergePhones(
      first.phones,
      [
        { number: '+91 98262 20716', label: 'Owner', source: 'visit' }, // same number, adds label
        { number: '98765 43210', label: 'Counter', source: 'visit' }, // new
      ],
      at,
    );
    expect(second.added).toEqual(['9876543210']);
    expect(second.phones).toHaveLength(2);
    expect(second.phones[0]!.label).toBe('Owner');
    expect(second.phones[0]!.source).toBe('google'); // never rewritten
  });

  it('does not overwrite an existing label', () => {
    const at = '2026-12-23T10:00:00.000Z';
    const base = mergePhones([], [{ number: '9826220716', label: 'Owner', source: 'visit' }], at).phones;
    const again = mergePhones(base, [{ number: '9826220716', label: 'Counter', source: 'call' }], at);
    expect(again.phones[0]!.label).toBe('Owner');
    expect(again.added).toEqual([]);
  });
});

describe('instagram preview parsing', () => {
  const page = `<html><head>
    <meta property="og:type" content="profile" />
    <meta property="og:image" content="https://scontent.cdninstagram.com/v/a.jpg?stp=dst-jpg_s150x150&amp;_nc_cat=110" />
    <meta property="og:title" content="FASHION FEVER &#x1f9ff; (&#064;fashion_fever_indore) &#x2022; Instagram photos and videos" />
    <meta property="og:description" content="85K Followers, 11 Following, 2,819 Posts - See Instagram photos and videos from FASHION FEVER (&#064;fashion_fever_indore)" />
  </head></html>`;

  it('reads name, counts and avatar from Open Graph tags', () => {
    const r = parseInstagramHtml(page, 'fashion_fever_indore');
    expect(r.isProfile).toBe(true);
    expect(r.name).toBe('FASHION FEVER 🧿');
    expect(r.followers).toBe('85K');
    expect(r.following).toBe('11');
    expect(r.posts).toBe('2,819');
    expect(r.image).toBe('https://scontent.cdninstagram.com/v/a.jpg?stp=dst-jpg_s150x150&_nc_cat=110');
  });

  it('treats a login wall (generic tags, no counts) as not a profile', () => {
    const wall = '<meta property="og:title" content="Instagram" /><meta property="og:description" content="Create an account or log in to Instagram." />';
    expect(parseInstagramHtml(wall, 'someone').isProfile).toBe(false);
    expect(parseInstagramHtml('', 'someone').isProfile).toBe(false);
  });

  it('decodes entities and validates handles', () => {
    expect(decodeEntities('A &amp; B &#064; &#x2022; &quot;x&quot;')).toBe('A & B @ • "x"');
    expect(normaliseHandle('@street.heat_spot')).toBe('street.heat_spot');
    expect(normaliseHandle('https://www.instagram.com/streetheatspot/?hl=en')).toBe('streetheatspot');
    expect(normaliseHandle('a/b')).toBeNull();
    expect(normaliseHandle('has space')).toBeNull();
    expect(normaliseHandle('x'.repeat(31))).toBeNull();
  });
});

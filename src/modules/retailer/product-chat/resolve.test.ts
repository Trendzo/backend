import { describe, expect, it } from 'vitest';
import { resolveText, tokens, type Candidate } from './resolve.js';

const cat = (id: string, label: string, parentLabel: string | null = null, gender: string = 'unisex'): Candidate =>
  ({ id, label, parentLabel, gender });

const CATEGORIES: Candidate[] = [
  cat('kurta_her', 'Kurtas', 'Ethnic Wear', 'her'),
  cat('kurta_him', 'Kurtas', 'Ethnic Wear', 'him'),
  cat('shirt_him', 'Shirts', 'Topwear', 'him'),
  cat('tops_her', 'Tops', 'Western Wear', 'her'),
  cat('dress', 'Dresses', 'Western Wear', 'her'),
  cat('jeans', 'Jeans', 'Bottomwear'),
  cat('lehenga', 'Lehengas', 'Ethnic Wear', 'her'),
  cat('tshirt', 'T-Shirts', 'Topwear'),
];

describe('product chat text resolution', () => {
  it('normalises case, punctuation and plurals', () => {
    expect(tokens('Women\'s Kurtas!')).toEqual(['women', 'kurta']);
    expect(tokens('Parties & Dresses')).toEqual(['party', 'dress']);
  });

  it('matches an exact label', () => {
    expect(resolveText('jeans', CATEGORIES).match?.id).toBe('jeans');
    expect(resolveText('Dresses', CATEGORIES).match?.id).toBe('dress');
  });

  it('matches a label inside a longer phrase', () => {
    expect(resolveText('cotton printed dress', CATEGORIES).match?.id).toBe('dress');
  });

  it('uses the stated audience to pick between same-named categories', () => {
    expect(resolveText('women kurta', CATEGORIES).match?.id).toBe('kurta_her');
    expect(resolveText('men kurta', CATEGORIES).match?.id).toBe('kurta_him');
  });

  it('uses a gender hint when the text does not state one', () => {
    expect(resolveText('kurta', CATEGORIES, 'him').match?.id).toBe('kurta_him');
  });

  it('returns options, not a match, when the text is ambiguous', () => {
    const result = resolveText('kurta', CATEGORIES);
    expect(result.match).toBeNull();
    expect(result.options.map((o) => o.id).sort()).toEqual(['kurta_her', 'kurta_him']);
  });

  it('returns nothing for unrelated text', () => {
    const result = resolveText('refrigerator', CATEGORIES);
    expect(result.match).toBeNull();
    expect(result.options).toEqual([]);
  });

  it('matches brands by name', () => {
    const brands: Candidate[] = [{ id: 'b1', label: 'Nike' }, { id: 'b2', label: 'Nikon' }, { id: 'b3', label: 'Fabindia' }];
    expect(resolveText('nike', brands).match?.id).toBe('b1');
    expect(resolveText('Fabindia', brands).match?.id).toBe('b3');
    expect(resolveText('Adidas', brands).match).toBeNull();
  });
});

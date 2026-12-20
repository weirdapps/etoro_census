import { describe, it, expect } from 'vitest';
import { boldTopN } from '../../analysis/lib/utils';

// 2026-12-19: the weekly census listed four gainers under a fixed "Top 5 Gainers"
// header, and the post was held for it. The header now counts the rows it heads.
describe('boldTopN', () => {
  it('counts the rows actually listed', () => {
    expect(boldTopN(4)).toBe('𝗧𝗼𝗽 𝟰');
    expect(boldTopN(5)).toBe('𝗧𝗼𝗽 𝟱');
    expect(boldTopN(1)).toBe('𝗧𝗼𝗽 𝟭');
  });

  it('renders every digit of a multi-digit count in bold', () => {
    expect(boldTopN(10)).toBe('𝗧𝗼𝗽 𝟭𝟬');
  });
});

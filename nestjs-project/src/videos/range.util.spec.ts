import { parseRangeHeader } from './range.util';

describe('parseRangeHeader', () => {
  const size = 1000;

  it.each([
    ['bytes=0-99', { start: 0, end: 99 }],
    ['bytes=900-', { start: 900, end: 999 }],
    ['bytes=-100', { start: 900, end: 999 }],
    ['bytes=0-5000', { start: 0, end: 999 }],
    ['bytes=-5000', { start: 0, end: 999 }],
  ])('should parse %s', (header, expected) => {
    expect(parseRangeHeader(header, size)).toEqual(expected);
  });

  it.each(['bytes=1000-', 'bytes=-0'])(
    'should report %s as unsatisfiable',
    (header) => {
      expect(parseRangeHeader(header, size)).toBe('unsatisfiable');
    },
  );

  it.each([undefined, 'items=0-1', 'bytes=0-1,5-6', 'bytes=-', 'bytes=50-10'])(
    'should ignore %s',
    (header) => {
      expect(parseRangeHeader(header, size)).toBeNull();
    },
  );
});

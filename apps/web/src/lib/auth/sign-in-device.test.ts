import { describe, expect, it } from 'vitest';

import { signInDevice } from './sign-in-device';

const locate = (city?: string, country?: string) =>
  signInDevice(
    new Headers({
      ...(city === undefined ? {} : { 'x-visitor-city': city }),
      ...(country === undefined ? {} : { 'x-visitor-country': country }),
    }),
  ).location;

describe('signInDevice location', () => {
  it.each([
    ['Mumbai', 'IN', 'Mumbai, IN'],
    ['S%C3%A3o%20Paulo', 'BR', 'São Paulo, BR'],
    ['Sa%CC%83o', undefined, 'São'],
    ["Saint-Jean%20(L'%C3%8Ele)%2FNord", 'CA', "Saint-Jean (L'Île)/Nord, CA"],
    [undefined, 'IN', 'IN'],
    ['Mumbai', 'in', 'Mumbai'],
    ['%E0%A4%A', 'IN', 'IN'],
    ['Bad%00City', 'IN', 'IN'],
    ['Bad%0ACity', undefined, null],
    ['abc%E2%80%AEdef', undefined, null],
    ['%3Cscript%3E', undefined, null],
    ['%20%20', undefined, null],
    ['a'.repeat(101), 'IN', 'IN'],
    ['a'.repeat(100), undefined, 'a'.repeat(100)],
    [undefined, 'IND', null],
    [undefined, undefined, null],
  ])('reads %s / %s', (city, country, expected) => {
    expect(locate(city, country)).toBe(expected);
  });

  it('keeps a trimmed, capped user agent and no address', () => {
    const headers = new Headers({
      'user-agent': ` ${'a'.repeat(600)} `,
      'x-forwarded-for': '203.0.113.7',
    });
    expect(signInDevice(headers)).toEqual({ userAgent: 'a'.repeat(512), location: null });
    expect(signInDevice(new Headers({ 'user-agent': '  ' })).userAgent).toBeNull();
    expect(signInDevice(new Headers()).userAgent).toBeNull();
  });
});

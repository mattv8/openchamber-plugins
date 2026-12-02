import { afterEach, expect, test } from 'bun:test';
import { compareVersions, isVersion, nextPatch, resolveReleaseVersion } from './version.js';

const original = process.env.RELEASE_VERSION;
afterEach(() => {
  if (original === undefined) delete process.env.RELEASE_VERSION;
  else process.env.RELEASE_VERSION = original;
});

test('validates version boundaries', () => {
  for (const value of ['0.0.0', '999999999.999999999.999999999']) expect(isVersion(value)).toBe(true);
  for (const value of ['01.0.0', '0.01.0', '0.0.01', '1000000000.0.0', '0.1000000000.0', '0.0.1000000000', '-1.0.0']) expect(isVersion(value)).toBe(false);
});

test('compares each component and increments patches', () => {
  for (const [a, b] of [['2.0.0', '1.999.999'], ['1.2.0', '1.1.999'], ['1.1.2', '1.1.1']]) expect(compareVersions(a!, b!)).toBeGreaterThan(0);
  expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
  expect(compareVersions('0.0.0', '1.0.0')).toBeLessThan(0);
  expect(nextPatch('1.2.9')).toBe('1.2.10');
  expect(() => nextPatch('1.2.999999999')).toThrow('Invalid semantic version');
});

test('resolves and validates release versions', () => {
  process.env.RELEASE_VERSION = '2.0.0';
  expect(resolveReleaseVersion('1.0.0')).toBe('2.0.0');
  process.env.RELEASE_VERSION = '0.9.0';
  expect(() => resolveReleaseVersion('1.0.0')).toThrow('below source');
  process.env.RELEASE_VERSION = '1.01.0';
  expect(() => resolveReleaseVersion('1.0.0')).toThrow('Invalid RELEASE_VERSION');
});

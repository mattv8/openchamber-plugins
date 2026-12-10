import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { antigravityScenario, controlledPath, hasExecutableAgy } from './antigravity.js';

const onlyRealFolder = (folder: string): boolean => folder === '/real';

test('accepts only the expected status entry and capabilities on the installed guest', () => {
  const guest = { id: 'antigravity', statusEntry: 'dist/status/long-running.html', capabilities: { requested: ['sessions', 'opencodePlugin'] } };
  expect(() => antigravityScenario.assertInstalled(guest)).not.toThrow();
  expect(() => antigravityScenario.assertInstalled({ ...guest, capabilities: { requested: ['opencodePlugin', 'sessions'] } })).not.toThrow();
  expect(() => antigravityScenario.assertInstalled({ ...guest, id: 'other' })).toThrow();
  expect(() => antigravityScenario.assertInstalled({ ...guest, statusEntry: 'wrong.html' })).toThrow();
  expect(() => antigravityScenario.assertInstalled({ ...guest, entry: 'panel.html' })).toThrow();
  expect(() => antigravityScenario.assertInstalled({ ...guest, pageEntry: 'page.html' })).toThrow();
  expect(() => antigravityScenario.assertInstalled({ ...guest, capabilities: { requested: ['opencodePlugin'] } })).toThrow();
  expect(() => antigravityScenario.assertInstalled({ ...guest, capabilities: { requested: ['sessions', 'opencodePlugin', 'network'] } })).toThrow();
});

test('drops inherited folders that hold an agy and keeps the remaining order', () => {
  const path = controlledPath(['/usr/bin', '/real', '/opt/bin'].join(delimiter), '/stand-in', onlyRealFolder, '/bun');
  expect(path.split(delimiter)).toEqual(['/stand-in', '/usr/bin', '/opt/bin', '/bun']);
});

test('puts the stand-in folder first even when it was inherited', () => {
  const path = controlledPath(['/usr/bin', '/stand-in'].join(delimiter), '/stand-in', () => false, '/bun').split(delimiter);
  expect(path[0]).toBe('/stand-in');
  expect(path.filter((folder) => folder === '/stand-in')).toHaveLength(2);
});

test('keeps the Bun folder once when inherited and appends it when absent', () => {
  expect(controlledPath(['/bun', '/usr/bin'].join(delimiter), '/stand-in', () => false, '/bun').split(delimiter)).toEqual(['/stand-in', '/bun', '/usr/bin']);
  expect(controlledPath('/usr/bin', '/stand-in', () => false, '/bun').split(delimiter)).toEqual(['/stand-in', '/usr/bin', '/bun']);
});

test('does not add the Bun folder when it holds an agy', () => {
  const path = controlledPath('/usr/bin', '/stand-in', (folder) => folder === '/bun', '/bun');
  expect(path.split(delimiter)).toEqual(['/stand-in', '/usr/bin']);
});

test('an empty inherited PATH yields only the stand-in and Bun folders', () => {
  expect(controlledPath('', '/stand-in', () => false, '/bun')).toBe(['/stand-in', '/bun'].join(delimiter));
});

test('ignores empty PATH entries, which POSIX reads as the current directory', () => {
  const path = controlledPath(['', '/usr/bin', ''].join(delimiter), '/stand-in', () => false, '/bun').split(delimiter);
  expect(path).toEqual(['/stand-in', '/usr/bin', '/bun']);
});

test('detects only executable agy files', () => {
  const folder = mkdtempSync(join(tmpdir(), 'agy-path-'));
  expect(hasExecutableAgy(folder)).toBe(false);
  const agy = join(folder, 'agy');
  writeFileSync(agy, '#!/bin/sh\n');
  chmodSync(agy, 0o644);
  expect(hasExecutableAgy(folder)).toBe(false);
  chmodSync(agy, 0o755);
  expect(hasExecutableAgy(folder)).toBe(true);
});

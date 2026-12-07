import { expect, test } from '@playwright/test';
import { API, heartOrigin } from '../src/lib/api';

test('Heart uses the browser origin for either desktop alias', () => {
  const configured = process.env.NEXT_PUBLIC_HEART_URL;
  expect(heartOrigin('https://mymio.local')).toBe(configured ?? 'https://mymio.local');
  expect(heartOrigin('http://mymio.localhost:8765')).toBe(configured ?? 'http://mymio.localhost:8765');
});

test('development and unrelated origins retain the configured Heart address', () => {
  for (const origin of [
    '',
    'http://127.0.0.1:3002',
    'http://mymio.local',
    'https://mymio.local:8765',
    'http://mymio.localhost:3002',
    'https://mymio.local.example',
  ]) {
    expect(heartOrigin(origin)).toBe(API);
  }
});

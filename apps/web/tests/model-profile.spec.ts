import { test, expect } from '@playwright/test';
import { mockModelCatalog } from './model-hub-fixture';
import type { ModelProfile } from '../src/lib/api';

test('separates parameters, disk size and training progress without inventing a speed or quality ranking', async ({ page }) => {
  const heart = await mockModelCatalog(page);
  const profile: ModelProfile = { parameter_count: 337096836, parameter_label: '337.1M', parameter_source: 'tensor-header', precision: 'FP32', training_step: 850000, speed_tier: 'standard', use_case: 'Polish voice cloning with the Base architecture.', quality_notes: 'Compare pronunciation using the same reference and text; checkpoint steps are not a quality score.', speed_notes: 'Similar inference work to other Base checkpoints at the same synthesis settings.', benchmarked: false, source_url: 'https://huggingface.co/Sticzu/marek-f5tts-polish' };
  const first = heart.catalog.models.find(model => model.id === 'french-base')!;
  Object.assign(first, { size_bytes: 3_380_000_000, model_profile: profile });
  const second = heart.catalog.models.find(model => model.id === 'french-legacy')!;
  Object.assign(second, { size_bytes: 1_350_000_000, model_profile: { ...profile, training_step: 1000000, use_case: 'Another checkpoint of the same Base architecture.' } });
  await page.goto('/models/?language=French');
  const weight = page.getByRole('article', { name: 'Weight French base weights', exact: true });
  await expect(weight).toContainText('Download size: 3.38 GB');
  await weight.getByText('Speed, quality and use', { exact: true }).click();
  await expect(weight.locator('.catalog-model-facts')).toContainText('Parameters337.1M');
  await expect(weight.locator('.catalog-model-facts')).toContainText('Weight precisionFP32');
  await expect(weight.locator('.catalog-model-facts')).toContainText('Training checkpoint850,000 steps');
  await expect(weight).toContainText('Latency has not been benchmarked on your device.');
  await expect(weight).toContainText('Similar inference work');
  await expect(weight.getByRole('link', { name: 'View model details', exact: true })).toHaveAttribute('href', 'https://huggingface.co/Sticzu/marek-f5tts-polish');
  await page.getByText('Speed or quality: what should I choose?', { exact: true }).click();
  const guide = page.locator('.catalog-choice-guide');
  await expect(guide).toContainText('Training steps are separate');
  await expect(guide).toContainText('16 does less work, 32 is a useful starting point, and 64 does more work.');
  await expect(guide).toContainText('A LoRA adapter reuses the base model');
  expect(heart.downloads).toEqual([]);
});

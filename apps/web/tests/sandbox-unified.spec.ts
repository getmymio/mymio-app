import {test,expect} from '@playwright/test';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {HEART} from './heart-fixture';
import {NATIVE_GENERATION_DEFAULTS} from '../src/components/voice-generation-controls';

test('one test selector adapts the form and keeps the donation overlay open while editing',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  await page.goto('/sandbox/?tab=tts');
  const selector=page.getByRole('combobox',{name:'What would you like to test?'});
  await expect(selector).toHaveValue('tts');
  await page.getByRole('textbox',{name:'Sandbox message'}).fill('Cześć! Dziękuję za stream.');
  await selector.selectOption('donation');
  await expect(page.getByRole('button',{name:'Edit donation details'})).toBeVisible();
  await page.getByRole('button',{name:'Open overlay preview'}).click();
  await expect(page.getByRole('complementary',{name:'Overlay preview'})).toBeVisible();
  await page.getByRole('textbox',{name:'Sandbox message'}).fill('Cześć wszystkim!');
  await page.getByRole('button',{name:'Test donation'}).click();
  await expect(page.getByRole('button',{name:'Generate speech'})).toBeEnabled();
  await expect(page.getByRole('complementary',{name:'Overlay preview'})).toBeVisible();
  await page.getByRole('button',{name:'Close preview'}).click();
  await expect(page.getByRole('complementary',{name:'Overlay preview'})).not.toBeVisible();
  await page.getByRole('tab',{name:'Personas',exact:true}).click();
  await expect(page.getByRole('button',{name:'Choose a test persona'})).toBeVisible();
  await expect(selector).toHaveCount(0);
  await page.getByRole('tab',{name:'Voices',exact:true}).click();
  await expect(selector).toHaveValue('donation');
  expect(fixture.liveRequests).toEqual([]);
});

test('voice settings open for the selected voice and generated WAV review is in My Voices',async({page})=>{
  await mockSpeechSandbox(page);
  await page.route(`${HEART}/api/profiles/sandbox-voice/generation`,async route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{profile_id:'sandbox-voice',name:'My sandbox voice',speed:1,generation:NATIVE_GENERATION_DEFAULTS}}));
  await page.goto('/sandbox/?tab=tts');
  await expect(page.getByRole('button',{name:'Adjust voice settings'})).toBeEnabled();
  await page.getByRole('button',{name:'Adjust voice settings'}).click();
  await expect(page.getByRole('dialog',{name:'Voice settings · My sandbox voice'})).toBeVisible();
  await page.getByRole('button',{name:'Close voice settings'}).click();
  await expect(page.getByLabel('Generated speech WAV')).toHaveCount(0);
  await page.goto('/voices/?section=review');
  await expect(page.getByRole('tab',{name:'Review generated audio'})).toHaveAttribute('aria-selected','true');
  await expect(page.getByLabel('Generated speech WAV')).toBeVisible();
});

test('hands a generated sandbox preview to voice audio review',async({page})=>{
  await mockSpeechSandbox(page);
  await page.goto('/sandbox/?tab=tts');
  await expect(page.getByRole('button',{name:'Generate preview'})).toBeEnabled();
  await page.getByRole('button',{name:'Generate preview'}).click();
  await expect(page.getByRole('button',{name:'Review this audio'})).toBeVisible();
  await page.getByRole('button',{name:'Review this audio'}).click();
  await expect(page.getByRole('tab',{name:'Review generated audio'})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('button',{name:'Use ready sandbox preview'})).toBeEnabled();
  await page.getByRole('button',{name:'Use ready sandbox preview'}).click();
  await expect(page.getByText('The selected sandbox preview and the settings captured for that generation will be copied into this review.')).toBeVisible();
});

test('keeps the floating overlay above mobile navigation',async({page})=>{
  await page.setViewportSize({width:320,height:640});await mockSpeechSandbox(page);await page.goto('/sandbox/?tab=tts');
  const selector=page.getByRole('combobox',{name:'What would you like to test?'});
  await expect(selector).toBeEnabled();await selector.selectOption('donation');
  await page.getByRole('button',{name:'Open overlay preview'}).click();
  const preview=page.getByRole('complementary',{name:'Overlay preview'}),nav=page.getByRole('navigation',{name:'Mobile navigation'});
  await expect(preview).toBeVisible();const overlayBox=await preview.boundingBox(),navBox=await nav.boundingBox();
  expect(overlayBox!.y+overlayBox!.height).toBeLessThanOrEqual(navBox!.y);
  await expect(preview.getByRole('button',{name:'Close preview'})).toBeInViewport();
});

test('supports keyboard tabs and preserves the selected voice test across persona visits',async({page})=>{
  const fixture=await mockSpeechSandbox(page);await page.goto('/sandbox/?tab=tts');
  const voices=page.getByRole('tab',{name:'Voices',exact:true}),personas=page.getByRole('tab',{name:'Personas',exact:true});
  await expect(voices).toHaveAttribute('aria-selected','true');
  await page.getByRole('combobox',{name:'What would you like to test?'}).selectOption('donation');
  await voices.focus();await page.keyboard.press('ArrowRight');
  await expect(personas).toBeFocused();await expect(personas).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('button',{name:'Generate reply'})).toBeVisible();
  await page.keyboard.press('ArrowLeft');await expect(voices).toBeFocused();
  await expect(page.getByRole('combobox',{name:'What would you like to test?'})).toHaveValue('donation');
  await page.goto('/sandbox/?tab=personas');await expect(personas).toHaveAttribute('aria-selected','true');
  expect(fixture.requests).toEqual([]);expect(fixture.liveRequests).toEqual([]);
});

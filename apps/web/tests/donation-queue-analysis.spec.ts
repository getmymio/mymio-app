import {test,expect} from '@playwright/test';
import {mockLiveExtras} from './live-extras-fixture';

test('shows received and prepared donation text and waits for analysis before approval',async({page})=>{
  const heart=await mockLiveExtras(page);
  const item=heart.items[0];
  item.status='reviewing';item._analysis_pending=true;
  item._received_text='dziekujeza ❤️';
  item.analysis={version:1,pending:true,changed:false,warnings:[],change_count:0,emote_count:0};
  await page.setViewportSize({width:320,height:900});
  await page.goto('/streamer/?tab=queue');
  const alert=page.getByRole('article',{name:'Alert from First viewer',exact:true});
  await expect(alert).toContainText('Preparing donation text before review');
  await expect(alert.getByRole('button',{name:'Approve alert',exact:true})).toBeDisabled();
  item.status='held';item._analysis_pending=false;item.text='dziękuję za ❤️';item.spoken_text='dziękuję za serce';
  item.analysis={version:1,pending:false,changed:true,warnings:['Review ambiguous spacing.'],change_count:2,emote_count:0,repair:{applied:true}};
  await page.getByRole('button',{name:'Refresh alert queue',exact:true}).click();
  await expect(alert.getByRole('button',{name:'Approve alert',exact:true})).toBeEnabled();
  await alert.getByText('Donation analysis and spoken text',{exact:true}).click();
  const detail=alert.locator('.live-reading-summary');
  await expect(detail).toContainText('dziekujeza ❤️');await expect(detail).toContainText('dziękuję za ❤️');
  await expect(detail).toContainText('dziękuję za serce');await expect(detail).toContainText('Review ambiguous spacing.');
  expect(heart.requests).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

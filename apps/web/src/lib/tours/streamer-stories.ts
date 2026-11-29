import {liveStories} from './streamer-scenes-live';
import {overlayStories} from './streamer-scenes-overlay';
import {contentStories} from './streamer-scenes-content';
import {beat,panel,scene,story,storyTour,type StreamerStory} from './streamer-story';
import type {Tour} from './types';

const overview=story('Follow a donation through Streamer',
  scene('tip-arrives','See where the donation lands','board',
    beat(3,'The connected provider sends a new donation.',panel('tip','Incoming donation','card', [['Sender','Nova'],['Amount','$10.00'],['Message','Thanks for the stream!']]),panel('dashboard','Dashboard','list',[['Latest donations','Waiting for the next tip']])),
    beat(4,'Open Dashboard to see the contribution and the goal it counts toward.',panel('tip','Incoming donation','card',[['Sender','Nova'],['Amount','$10.00']]),panel('dashboard','Dashboard','meter',[['Latest donation','Nova · $10.00','good'],['Microphone goal','$50 of $100','active']],{level:50}))),
  scene('decide','Check whether the message can play','route',
    beat(3,'Message rules and review settings decide where each alert goes.',panel('message','Incoming alert','card',[['Message','Thanks for the stream!']]),panel('queue','Review queue','list',[['Status','Being checked','wait']])),
    beat(4,'If an alert needs approval, open Review queue and read the reason.',panel('message','Incoming alert','card',[['Message','Thanks for the stream!']]),panel('queue','Review queue','list',[['Status','Needs approval','wait'],['Next step','Open the alert','active']])),
    beat(4,'An approved alert can wait in the delivery queue.',panel('queue','Review queue','list',[['Status','Queued','good']]),panel('voice','Voice Rules','form',[['Default voice','Everyday voice'],['Overlay','Base style']]))),
  scene('deliver-alert','Rehearse the design, then check it in OBS','canvas',
    beat(3,'Open Overlay & OBS to rehearse a sample in the editor.',panel('draft','Private preview','overlay',[['Nova · $10.00','Thanks for the stream!']],{art:'shiba-mail'}),panel('obs','OBS scene','screen',[['Output','Waiting for an alert']],{variant:'blank'})),
    beat(4,'Add the saved Browser Source in OBS and check a test alert while off air.',panel('draft','Browser Source','form',[['Design','Saved','good'],['Canvas','1920 × 1080']]),panel('obs','OBS scene','screen',[['Nova · $10.00','Thanks for the stream!']],{art:'shiba-mail'}))));

const tools=story('Control the stream from one place',
  scene('saved-buttons','Turn a saved button into an automation','route',
    beat(3,'Save an action button in Launchpad first. Choose it when you create an automation.',panel('button','Launchpad','list',[['Celebrate','Saved button','good']]),panel('rule','Automation','form',[['Run button','Celebrate'],['Trigger','Donation finished']])),
    beat(4,'Test the trigger before enabling it. The test checks the match without running the button.',panel('rule','Test rule','form',[['Example donation','£15.00'],['Result','Matches','good']]))),
  scene('countdown-widget','Put a timer or event list on screen','canvas',
    beat(3,'Open Countdown, choose the length and copy its Browser Source URL into OBS.',panel('timer','Countdown','form',[['Countdown','Starting soon'],['Time','05:00']]),panel('obs','OBS Browser Source','screen',[['URL','Countdown widget','active']])),
    beat(4,'Start or pause the timer here or with a saved Launchpad action. Use Event list to show recent activity.',panel('timer','Countdown','card',[['Remaining','04:42','active']]),panel('events','Event list','list',[['BlueJay','Membership'],['Nova','Tip']]))),
  scene('counter-widget','Keep a running total','board',
    beat(3,'Add a named counter for wins, attempts or anything you track.',panel('count','Stream counters','list',[['Wins','4'],['Attempts','9']])),
    beat(4,'Adjust the counter here or on Launchpad. Its OBS source displays the saved value.',panel('count','Wins','card',[['Add one','Pressed','active']]),panel('onscreen','OBS widget','screen',[['Wins','5','good']]))));

export const streamerStories:Readonly<Record<string,StreamerStory>>={
  ...liveStories,...overlayStories,...contentStories,'menu-streamer':overview,'streamer-tools':tools,
};

export function resolveStreamerStory(id:string,advanced:boolean):Tour|null {
  const found=streamerStories[id];
  return found?storyTour(id,found,advanced):null;
}

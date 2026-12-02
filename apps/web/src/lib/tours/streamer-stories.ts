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

const facecast=story('Set up an avatar or camera effects in OBS',
  scene('facecast-tracking','Set up your avatar and tracking','route',
    beat(3,'Choose Open avatar studio and select an avatar from the Avatar tab.',
      panel('facecast','Avatar studio','form',[['Open avatar studio','Camera controls','active']]),
      panel('avatar','Avatar preview','portrait',[['Avatar','Selected']],{art:'shiba',variant:'idle'})),
    beat(4,'Choose Start camera in Tracking. The avatar preview follows your head movement and expressions.',
      panel('facecast','Tracking','form',[['Tracking input','Face tracking'],['Start camera','Running','good']]),
      panel('avatar','Avatar preview','portrait',[['Preview','Following your movement','good']],{art:'shiba',variant:'normal'}))),
  scene('facecast-obs-camera','Track with your existing OBS camera','route',
    beat(4,'Use a Video Capture Device in OBS for your webcam. Open the gear next to Start Virtual Camera, choose Source, and select that webcam.',
      panel('obs','OBS Virtual Camera','form',[['Output Type','Source','active'],['Camera','Webcam','good']])),
    beat(4,'Click Start Virtual Camera in OBS. In Facecast Tracking, open Camera source and choose OBS Virtual Camera. Use Refresh cameras if needed.',
      panel('obs','OBS Controls','form',[['Start Virtual Camera','Running','good']]),
      panel('facecast','Tracking','form',[['Camera source','OBS Virtual Camera','active'],['Refresh cameras','Find camera']])),
    beat(4,'Choose Start camera in Facecast. Your OBS webcam drives the avatar and gestures for camera effects.',
      panel('facecast','Tracking','form',[['Start camera','Using OBS Virtual Camera','good']]),
      panel('avatar','Avatar preview','portrait',[['Pose','Following the webcam','active']],{art:'shiba',variant:'normal'}))),
  scene('facecast-obs','Show your avatar on stream','route',
    beat(4,'With your avatar selected, open Output and choose Use in OBS. Mymio saves that avatar for the Browser Source.',
      panel('avatar','Facecast Output','form',[['Use in OBS','Save selected avatar','active']]),
      panel('obs','OBS output','portrait',[['Avatar','Ready to display','good']],{art:'shiba',variant:'idle'})),
    beat(4,'Choose Copy avatar URL and paste it into a 1280 × 720 OBS Browser Source. For an existing source, refresh its cache in Properties.',
      panel('avatar','Facecast Output','form',[['Copy avatar URL','OBS link','active']]),
      panel('obs','OBS Browser Source','form',[['URL','Facecast output','good'],['Source size','1280 × 720'],['Refresh cache of current page','Existing source']])),
    beat(4,'Keep the Facecast tab open with its camera or microphone running. The avatar in OBS follows automatically. Keep Facecast visible if movement pauses.',
      panel('tracking','Facecast Tracking','form',[['Camera or microphone','Running','active']]),
      panel('avatar','Facecast in OBS','portrait',[['Avatar output','Following Facecast','good']],{art:'shiba',variant:'normal'})),
    beat(4,'For tracking directly in OBS, right-click the Browser Source and open Interact. Move to the lower-right corner and choose Start camera.',
      panel('obs','OBS Browser Source','form',[['Interact','Start camera','active']]),
      panel('avatar','Facecast in OBS','portrait',[['Avatar output','Tracking in OBS','good']],{art:'shiba',variant:'normal'})),
    beat(4,'If you have trouble setting up the Browser Source, choose Chroma Key Green in Facecast and open the capture view. Add it to OBS with Window Capture.',
      panel('avatar','Facecast Output','form',[['Background','Chroma Key Green'],['Open capture view','Selected','active']]),
      panel('obs','OBS Window Capture','form',[['Window','Facecast'],['Filter','Chroma Key','good']]))),
  scene('facecast-interactions','Try viewer effects before enabling them','board',
    beat(3,'Choose Open camera effects to preview effects for your real camera. In Avatar studio, use Interactions to preview with your avatar.',
      panel('effects','Camera effects','form',[['Preview effect','Test an effect'],['Play preview','Selected','active']]),
      panel('preview','Effects preview','screen',[['Effect','Private preview','good']])),
    beat(4,'In Camera effects, copy the transparent URL from OBS output. Add it as a Browser Source above your camera.',
      panel('effects','OBS output','form',[['Copy effects URL','Transparent layer','active']]),
      panel('obs','OBS sources','list',[['Facecast effects','Above camera','active'],['Webcam','Video source','good']])),
    beat(4,'Choose Preview in OBS when you want to see the effect on the OBS source. Turn on Track hands in Tracking to catch or pick up objects.',
      panel('effects','Interactions','form',[['Preview in OBS','Send effect','active'],['Track hands','Catch and pick up','good']]),
      panel('obs','Camera in OBS','screen',[['Effect','Gesture controls ready','good']])),
    beat(4,'Open Viewer inputs to enable and save the donation or Twitch rewards you want to use.',
      panel('effects','Viewer inputs','form',[['Donation tags','Optional'],['Twitch channel points','Optional'],['Save viewer inputs','Ready','active']]))));

export const streamerStories:Readonly<Record<string,StreamerStory>>={
  ...liveStories,...overlayStories,...contentStories,'menu-streamer':overview,'streamer-tools':tools,'streamer-facecast':facecast,
};

export function resolveStreamerStory(id:string,advanced:boolean):Tour|null {
  const found=streamerStories[id];
  return found?storyTour(id,found,advanced):null;
}

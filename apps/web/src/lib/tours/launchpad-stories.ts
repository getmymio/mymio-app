import {beat,panel,scene,story,storyTour,type StreamerStory} from './streamer-story';
import type {Tour} from './types';

const board=scene('pad-trigger','Run a board button','route',
  beat(3,'Read the connection badge and the action beneath a button before pressing it.',
    panel('board','Action board','list',[['Connection','Connected','good'],['Pause queue','Pause delivery']])),
  beat(4,'In this example, pressing Pause queue asks Live to hold delivery.',
    panel('board','Action board','list',[['Pause queue','Pressed','active']]),
    panel('delivery','Delivery','card',[['Previous state','Running'],['Confirmation','Delivery paused','wait']])),
  beat(4,'Read the confirmation. If the connection drops, check the queue before repeating the action.',
    panel('board','Action board','card',[['Status','Delivery paused','wait']]),
    panel('delivery','Queue','list',[['Waiting alerts','Still in the queue'],['When ready','Resume delivery']])));

const edit=scene('pad-edit','Build a button without firing it','board',
  beat(3,'Choose Edit board, then Add button. Pick an OBS preset or choose Blank button to set up your own actions.',
    panel('edit','Add button','list',[['OBS','Switch OBS scene'],['Set up','Choose a scene'],['Blank button','Start from scratch']])),
  beat(4,'Choose an existing scene in OBS. Add next action to build a sequence and use the arrows to change its order.',
    panel('edit','Action sequence','list',[['1 · Switch OBS scene','Break'],['2 · Restart media','Break intro']])),
  beat(4,'Save button adds it to the board. Choose Done editing to use it. A configured OBS action requires an OBS connection.',
    panel('edit','Edit board','card',[['Save button','Button saved','good']]),
    panel('tile','Action board','card',[['Start break','2 actions'],['Done editing','Ready to press','active']])));

const pending=scene('pad-pending','Follow an alert before delivery','board',
  beat(3,'Queue opens on Pending. A message can appear here while being checked, waiting for review, queued, or in delivery.',
    panel('queue','Pending','list',[['Nova','Checking','wait'],['Ash','Queued']])),
  beat(4,'Pause delivery holds the queue. The active OBS scene can also hold delivery under a saved scene rule.',
    panel('queue','Donation queue','list',[['Delivery','Paused by scene','wait'],['Ash','Queued']])),
  beat(4,'Check the status before resuming. Alerts still needing approval have a separate Needs review filter.',
    panel('queue','Queue view','list',[['Pending','Queued alerts'],['Needs review','Held alerts','active']])));

const review=scene('pad-review','Decide whether an alert can play','compare',
  beat(4,'In Needs review, read the reason and compare the received message with the version prepared for speech when they differ.',
    panel('received','Received','text',[['Nova','Thanksforthe great stream!']]),
    panel('speech','Ready for speech','text',[['Nova','Thanks for the great stream!']])),
  beat(4,'Approve lets the alert continue through the delivery queue. Reject keeps it from playing.',
    panel('choice','Needs review','form',[['Choice','Approve','active']]),
    panel('after','Pending','list',[['Nova','Queued','good'],['Playback','Waits for delivery']])));

const history=scene('pad-history','Check what happened to an alert','board',
  beat(3,'Choose Recent history to see the recent queue entries, including finished and rejected alerts.',
    panel('feed','Recent history','list',[['Ash','Delivered','good'],['Nova','Rejected','stop']])),
  beat(4,'Look at the status and the message together. Opening history leaves the queue as it is.',
    panel('feed','Queue entry','card',[['Sender','Ash'],['Message','See you tomorrow!'],['Status','Delivered','good']])));

const dashboard=scene('pad-dashboard','Read the live overview','board',
  beat(4,'Open Dashboard to watch connected channels. Filter Activity and Multi-chat by platform or channel.',
    panel('activity','Activity feed','list',[['Nova','First recorded tip','good'],['Ari','YouTube membership']]),
    panel('chat','Multi-chat','list',[['Twitch','Hello, chat!'],['YouTube','Great stream!']])),
  beat(4,'Use Layout to resize or reorder panels. Turn on a second feed to track another channel, or open the OBS program preview.',
    panel('layout','Dashboard layout','form',[['Activity feed','Half width'],['Second activity feed','On','active'],['OBS program preview','On','active']]),
    panel('feed','Second activity feed','list',[['Platform','YouTube','active'],['Event','Membership']])),
  beat(4,'Overview keeps donation totals, goals, and delivery status in reach. Open Queue to review a held alert.',
    panel('goal','Microphone goal','meter',[['Raised','$35 of $100']],{level:35}),
    panel('go','Queue','list',[['Delivery','Running','good'],['Needs review','1 alert','wait']])));

const voices=scene('pad-voice','Change the default donation voice','route',
  beat(3,'In Quick Controls, choose Change voice and select a saved voice. Automatic voice restores automatic selection.',
    panel('pick','Donation voice','form',[['Voice','Everyday voice','active']])),
  beat(4,'Choose Apply voice. A donation rule or button with its own voice can still select a different voice.',
    panel('pick','Apply voice','card',[['Default','Everyday voice','good']]),
    panel('rule','Example alert','list',[['Default donation','Everyday voice'],['Button override','Celebration voice']])));

const personas=scene('pad-persona','Choose how chat replies are handled','route',
  beat(3,'Choose Change persona, select a saved persona and turn on Persona replies.',
    panel('persona','Chat persona','form',[['Persona','Arcade host'],['Persona replies','On','active']])),
  beat(4,'Choose Apply persona to save the change. To pause persona replies later, switch them off and apply again.',
    panel('persona','Apply persona','card',[['Persona','Arcade host','good'],['Replies','Enabled','good']])));

const twitch=scene('pad-twitch','Manage your Twitch broadcast','route',
  beat(4,'Open Platform tools, then Twitch tools. Connect your channel to load its title, category and stream status.',
    panel('account','Twitch tools','form',[['Connection','Connected','good'],['Category','Just Chatting'],['Stream status','Live']])),
  beat(4,'Create a poll or prediction. If your account grants ad permissions, use Ads to see the schedule or snooze the next ad.',
    panel('engagement','Predictions','list',[['Will we win?','Accepting entries','active'],['After entries close','Resolve with winner']]),
    panel('ads','Ads','card',[['Next ad','In 4 minutes'],['Action','Snooze next ad','active']])));

const quick=scene('pad-quick-actions','Operate the stream from Quick Controls','board',
  beat(4,'Pause delivery or mute alert audio from the Alerts card. Choose Review alerts if messages are held.',
    panel('alerts','Alerts','list',[['Delivery','Paused','wait'],['Needs review','2 alerts']])),
  beat(4,'Start the countdown and use the plus or minus buttons to update the selected counter.',
    panel('timer','Countdown','card',[['Starting soon','04:52','active']]),
    panel('counter','Counters','card',[['Wins','3'],['Add 1','Pressed','active']])),
  beat(4,'Choose New poll to select a destination. Pause automations directly from their card.',
    panel('poll','Quick poll','form',[['Destination','YouTube poll'],['Question','Next map?']]),
    panel('automations','Automations','list',[['Status','Paused','wait']])));

const devices=scene('pad-devices','Use the same board on another display','route',
  beat(3,'Use Pop out for a separate window on this computer. For another device, open Devices on the streaming computer.',
    panel('desktop','Launchpad','list',[['Pop out','Separate window'],['Devices','Wi-Fi sharing','active']])),
  beat(4,'Turn on Wi-Fi sharing and open the address shown on the other device. Enter the code from the desktop.',
    panel('desktop','Devices','card',[['Wi-Fi sharing','On'],['Pairing code','Shown on desktop']]),
    panel('device','Second device','form',[['Address','Open shared address'],['Pair','Enter six digits','active']])),
  beat(3,'After pairing, both displays operate the same board and queue.',
    panel('desktop','Desktop board','card',[['Delivery','Running','good']]),
    panel('device','Paired board','card',[['Delivery','Running','good']])));

const stories:Record<string,StreamerStory>={
  'menu-launchpad':story('Find your way around Launchpad',board,review,dashboard,voices,devices),
  'launchpad-board':story('Run and edit your action board',board,edit,devices),
  'launchpad-queue-waiting':story('Follow the pending queue',pending,review),
  'launchpad-queue-review':story('Review a held alert',review,history),
  'launchpad-queue-history':story('Read recent queue history',history),
  'launchpad-dashboard':story('Read your stream dashboard',dashboard),
  'launchpad-controls':story('Operate the stream with Quick Controls',quick,voices,personas,twitch),
};

export function launchpadStory(id:string|null):Tour{
  const key=id&&Object.hasOwn(stories,id)?id:'launchpad-board';
  return storyTour(key,stories[key],false)!;
}

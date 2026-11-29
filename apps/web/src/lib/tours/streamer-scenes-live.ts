import {advancedScene, beat, panel, scene, story, type StreamerStory} from './streamer-story';

const dashboard = scene('incoming-tip', 'Follow one donation', 'board',
  beat(3, 'Look in Latest donations for the sender and the original message.',
    panel('tips', 'Latest donations', 'list', [['Casey', 'Great stream! · £10', 'active'], ['Robin', 'Good luck! · £5']])),
  beat(3, 'Check the delivery status to see whether the alert can play.',
    panel('tips', 'Latest donations', 'list', [['Casey', 'Great stream! · £10']]),
    panel('delivery', 'Alert queue', 'card', [['Needs approval', '1', 'wait'], ['Queued for delivery', '0']])),
  beat(4, 'Choose Open review queue to read the held message.',
    panel('delivery', 'Alert queue', 'card', [['Open review queue', 'Casey · £10', 'active']]),
    panel('held', 'Alerts awaiting review', 'list', [['Casey', 'Needs approval', 'wait']])),
  beat(4, 'Approve Casey’s message to add it to the playback queue.',
    panel('held', 'Approve alert', 'form', [['Casey · £10', 'Approved', 'good']]),
    panel('delivery', 'All pending alerts', 'list', [['Casey', 'Queued', 'wait']])),
  beat(4, 'When its turn arrives, Mymio prepares the selected voice.',
    panel('delivery', 'Alert queue', 'wave', [['Casey', 'Preparing speech', 'active']])),
  beat(4, 'Once the speech is ready and delivery is allowed, the alert appears in OBS.',
    panel('obs', 'OBS Browser Source', 'overlay', [['Casey · £10', 'Great stream!', 'good']])));

const privateTest = scene('first-private-tip', 'Try a donation before going live', 'route',
  beat(3, 'Choose Try a private donation on the empty Dashboard.',
    panel('dashboard', 'Dashboard', 'card', [['Try your first alert in private', 'Try a private donation', 'active']])),
  beat(4, 'In Speech sandbox, enter a sample message and choose Test donation.',
    panel('sandbox', 'Speech sandbox', 'form', [['Donation message', 'Nice save!'], ['Test donation', 'Private test', 'active']])),
  beat(4, 'Inspect the prepared words and open the overlay preview on this computer.',
    panel('sandbox', 'Test result', 'text', [['Prepared message', 'Nice save!', 'good']]),
    panel('preview', 'Overlay preview', 'overlay', [['Donor', 'Casey'], ['Message', 'Nice save!']])));

const liveTest = scene('live-obs-test', 'Check picture and sound in OBS', 'route',
  beat(3, 'While off air, open Set up test alert on the Dashboard.',
    panel('form', 'Send a test alert', 'form', [['From', 'Casey'], ['Amount', '10 GBP'], ['Message', 'Checking the microphone.']])),
  beat(4, 'Choose Trigger test alert. This test enters the live queue and can appear in OBS.',
    panel('form', 'Send a test alert', 'form', [['Trigger test alert', 'Send to the live queue', 'active']]),
    panel('queue', 'Review queue', 'list', [['Casey · Test alert', 'Queued', 'wait']])),
  beat(4, 'After approval and speech preparation, watch the source and its audio meter in OBS.',
    panel('queue', 'Review queue', 'list', [['Casey · Test alert', 'In delivery', 'active']]),
    panel('obs', 'OBS preview', 'screen', [['Browser Source', 'Checking the microphone.', 'good'], ['Audio mixer', 'Signal received', 'good']])),
  beat(4, 'Once you see and hear the expected result, confirm it on the Dashboard.',
    panel('obs', 'OBS preview', 'screen', [['Browser Source', 'Test checked', 'good']]),
    panel('verify', 'Last test submitted', 'form', [['I checked this test alert in OBS', 'Checked', 'good']])));

const unconfirmedTest = scene('trace-test', 'Find a missing test', 'compare',
  beat(3, 'If a test is unconfirmed, check the review queue before sending another.',
    panel('feedback', 'Last test needs checking', 'card', [['Casey', 'Submission unconfirmed', 'wait'], ['Open review queue', 'Check first', 'active']])),
  beat(4, 'A held test waits for approval. An approved test can still be waiting for its turn.',
    panel('held', 'Messages under review', 'list', [['Robin · Test alert', 'Needs approval', 'wait']]),
    panel('pending', 'All pending alerts', 'list', [['Casey · Test alert', 'Queued', 'active']])),
  beat(4, 'If delivery finished but you heard nothing, check Voice errors and the source in OBS.',
    panel('pending', 'Recent queue activity', 'list', [['Casey · Test alert', 'Delivered', 'good']]),
    panel('errors', 'Voice errors', 'card', [['Check speech and OBS playback', 'Inspect this alert', 'active']])));

const history = scene('donation-history', 'Find an older donation', 'board',
  beat(3, 'Latest donations starts with the five most recent entries.',
    panel('list', 'Latest donations', 'list', [['Latest', 'Casey · £10'], ['Fifth', 'Robin · £5']])),
  beat(3, 'When more entries are available, expand the list.',
    panel('list', 'Latest donations', 'list', [['Show all 8 recent alerts', 'Expand history', 'active'], ['Sixth', 'Jules · £3']])),
  beat(4, 'Read the earlier message and its time. Use Show fewer to return.',
    panel('list', 'Latest donations', 'list', [['Jules · £3', 'Good luck with the final!'], ['Show fewer', 'Latest five', 'active']])));

const contributions = advancedScene('contribution-totals', 'Read the contribution totals', 'compare',
  beat(3, 'Recent contributions keeps a separate total for each currency.',
    panel('gbp', 'GBP', 'card', [['Total', '£30'], ['Today', '£10']]),
    panel('eur', 'EUR', 'card', [['Total', '€20'], ['Today', '€5']])),
  beat(4, 'Turn on Show test alerts to include rehearsals in this history view.',
    panel('gbp', 'Recent contributions', 'form', [['Show test alerts', 'On', 'active']]),
    panel('recent', 'Latest donations', 'list', [['Casey · £10', 'TEST', 'wait'], ['Robin · £5', 'Real contribution']])),
  beat(4, 'Turn it off to return to real contributions. Each goal has its own test-counting choice.',
    panel('gbp', 'Recent contributions', 'form', [['Show test alerts', 'Off']]),
    panel('recent', 'Latest donations', 'list', [['Robin · £5', 'Real contribution', 'good']])));

const createGoal = scene('goal-setup', 'Create a goal that counts the right tips', 'board',
  beat(3, 'Choose New goal and name what you are raising money for.',
    panel('goal', 'Donation goals', 'form', [['New goal', 'Goal name', 'active'], ['Goal name', 'Studio microphone']])),
  beat(4, 'Choose the currency and target. Leave test alerts unchecked to count real tips.',
    panel('goal', 'Goal details', 'form', [['Goal currency', 'GBP'], ['Target amount', '100'], ['Count test alerts toward this goal', 'Off']])),
  beat(3, 'Choose Create goal with Goal is active checked.',
    panel('goal', 'Donation goals', 'meter', [['Studio microphone', '£0 of £100', 'good']], {level:0})),
  beat(4, 'A new £10 contribution advances this goal. A tip in another currency does not.',
    panel('tips', 'Latest donations', 'list', [['Casey', '£10', 'good'], ['Jules', '€5']]),
    panel('goal', 'Studio microphone', 'meter', [['In progress', '£10 of £100', 'good']], {level:10})));

const publishGoal = scene('goal-source', 'Show the goal on stream', 'route',
  beat(3, 'Open OBS goal overlay on the saved goal.',
    panel('source', 'OBS goal overlay', 'meter', [['Studio microphone', '£10 of £100']], {level:10})),
  beat(3, 'Choose Copy goal URL and paste it into its own Browser Source in OBS.',
    panel('source', 'OBS goal overlay', 'form', [['Copy goal URL', 'Goal URL copied', 'good']]),
    panel('obs', 'OBS Browser Source', 'screen', [['Source name', 'Microphone goal'], ['URL', 'Goal widget', 'active']])),
  beat(4, 'Future matching contributions update the progress on screen.',
    panel('source', 'Studio microphone', 'meter', [['New total', '£25 of £100', 'good']], {level:25}),
    panel('obs', 'Microphone goal in OBS', 'meter', [['Studio microphone', '25%', 'good']], {level:25})));

const pauseGoal = scene('goal-pause', 'Pause a goal and keep its progress', 'timeline',
  beat(3, 'Use Pause on the goal you want to stop counting toward.',
    panel('goal', 'Studio microphone', 'meter', [['In progress', '£25 of £100'], ['Pause', 'Selected', 'active']], {level:25})),
  beat(3, 'New tips can appear in history while the goal stays paused.',
    panel('goal', 'Studio microphone', 'meter', [['Paused', '£25 of £100', 'wait']], {level:25}),
    panel('activity', 'Latest donations', 'list', [['Robin', '£5']])),
  beat(4, 'Choose Resume when you want new matching tips to count again.',
    panel('goal', 'Studio microphone', 'meter', [['In progress', '£25 of £100', 'good']], {level:25})));

const supporterWidget = scene('latest-supporter', 'Display the latest supporter', 'canvas',
  beat(3, 'Under More OBS widgets, open Latest supporter.',
    panel('widget', 'Latest supporter', 'card', [['Current supporter', 'Robin', 'active']])),
  beat(4, 'Use Open preview to check the widget, then Copy URL for a separate Browser Source.',
    panel('widget', 'Latest supporter', 'form', [['Open preview', 'Robin · £5'], ['Copy URL', 'Latest supporter URL copied', 'good']]),
    panel('obs', 'OBS Browser Source', 'screen', [['Source name', 'Latest supporter'], ['Showing', 'Robin · £5']])),
  beat(4, 'When a real donation goes on air, its sender becomes the latest supporter. Held donations and tests leave the widget alone.',
    panel('incoming', 'Alert queue', 'list', [['Casey · £10', 'In delivery', 'active']]),
    panel('obs', 'Latest supporter in OBS', 'screen', [['Supporter', 'Casey · £10', 'good']])));

const totalWidget = scene('currency-widget', 'Show a contribution total in OBS', 'canvas',
  beat(3, 'Under More OBS widgets, open Contribution total and choose its currency.',
    panel('widget', 'Contribution total', 'form', [['Currency', 'EUR', 'active'], ['Preview', '€20']])),
  beat(4, 'Copy the URL after choosing the currency. Paste it in a separate OBS Browser Source.',
    panel('widget', 'Contribution total', 'form', [['Copy URL', 'EUR widget URL copied', 'good']]),
    panel('obs', 'Contribution total in OBS', 'screen', [['Total', '€20']])),
  beat(4, 'A real €5 tip raises this retained total to €25. GBP tips and test alerts do not add to this widget.',
    panel('incoming', 'Latest donations', 'list', [['Jules', '€5', 'active'], ['Casey', '£10']]),
    panel('obs', 'Contribution total in OBS', 'screen', [['EUR total', '€25', 'good']])));

const review = scene('review-alert', 'Decide whether a held message can play', 'route',
  beat(3, 'Open review queue and choose Messages under review.',
    panel('review', 'Alerts awaiting review', 'list', [['Casey · £10', 'Needs approval', 'wait'], ['Robin · £5', 'Being checked', 'wait']])),
  beat(4, 'Read the message, the prepared wording when available, and the review reason.',
    panel('review', 'Casey · £10', 'text', [['Message', 'Great final round!'], ['Review reason', 'Human review requested', 'wait']])),
  beat(4, 'Approve alert puts this message in line for playback. Reject alert keeps it off stream.',
    panel('decision', 'Human decision', 'form', [['Approve alert', 'Selected for Casey', 'active'], ['Reject alert', 'Other choice']]),
    panel('review', 'All pending alerts', 'list', [['Casey · £10', 'Queued', 'good']])),
  beat(4, 'For Robin’s held message, Reject alert ends its route here. OBS never receives this alert.',
    panel('review', 'Robin · £5', 'card', [['Reject alert', 'Rejected', 'stop']]),
    panel('activity', 'Recent queue activity', 'list', [['Robin', 'Rejected', 'stop']])));

const queueTimeline = scene('queue-delivery', 'See what happens after approval', 'timeline',
  beat(3, 'Select All pending alerts to see who is still waiting.',
    panel('queue', 'All pending alerts', 'list', [['Casey', 'Queued', 'wait'], ['Robin', 'Needs approval', 'wait']])),
  beat(4, 'For a spoken alert, Mymio prepares the speech before the overlay appears.',
    panel('queue', 'Alert queue', 'wave', [['Casey', 'Preparing speech', 'active'], ['Robin', 'Needs approval', 'wait']])),
  beat(4, 'Only one alert plays at once. The next eligible alert follows the saved gap.',
    panel('queue', 'Alert queue', 'list', [['Casey', 'In delivery', 'active'], ['Next alert', 'After cooldown', 'wait']])),
  beat(3, 'Use Recent queue activity to check the outcome for that sender.',
    panel('queue', 'Recent queue activity', 'list', [['Casey', 'Delivered', 'good'], ['Robin', 'Needs approval', 'wait']])));

const pauseDelivery = scene('pause-delivery', 'Pause the next alert', 'timeline',
  beat(3, 'Choose Pause upcoming alerts while an alert is playing.',
    panel('playback', 'Alert queue', 'list', [['Casey', 'In delivery', 'active'], ['Robin', 'Queued', 'wait']])),
  beat(4, 'The current alert finishes. Pending alerts keep their places.',
    panel('playback', 'Upcoming alerts paused', 'list', [['Casey', 'Delivered', 'good'], ['Robin', 'Queued', 'wait']])),
  beat(3, 'Choose Resume upcoming alerts when the scene is ready.',
    panel('playback', 'Alert queue', 'list', [['Resume upcoming alerts', 'Selected', 'active'], ['Robin', 'Next eligible alert', 'good']])));

const reviewPolicy = scene('review-policy', 'Choose who checks future alerts', 'compare',
  beat(4, 'Open Queue settings. Under Review mode, choose who reviews new arrivals.',
    panel('policy', 'Review mode', 'form', [['Local AI review, with human fallback', 'Selected', 'active'], ['Hold every alert for a human', 'Available'], ['Off - send alerts without review', 'Available']])),
  beat(4, 'With local AI review, an alert that cannot be checked waits for a person.',
    panel('policy', 'Automatic review is unavailable', 'card', [['New donation', 'Human decision needed', 'wait']]),
    panel('inbox', 'Messages under review', 'list', [['Robin', 'Needs approval', 'wait']])),
  beat(4, 'Choose Save queue settings. Changing the review mode leaves earlier holds in place.',
    panel('policy', 'Queue settings', 'form', [['Save queue settings', 'Saved', 'good']]),
    panel('inbox', 'Messages under review', 'list', [['Robin', 'Needs approval', 'wait']])));

const timing = advancedScene('queue-timing', 'Set the space between alerts', 'timeline',
  beat(3, 'Set Visible duration and Gap between alerts in Queue settings.',
    panel('timing', 'Queue settings', 'form', [['Visible duration (seconds)', '5'], ['Gap between alerts (seconds)', '3'], ['Maximum pending alerts', '20']])),
  beat(4, 'Save queue settings. A seven-second voice can extend this five-second display.',
    panel('timing', 'Casey · Spoken alert', 'wave', [['Visible duration', '5 seconds'], ['Speech', '7 seconds', 'active']])),
  beat(4, 'After the alert finishes, the saved gap runs before the next eligible alert.',
    panel('timing', 'Delivery order', 'list', [['Casey', 'Speech finished', 'good'], ['Gap', '3 seconds', 'wait'], ['Robin', 'Next in line']])));

const audioErrors = scene('silent-alert', 'Trace a silent alert', 'compare',
  beat(3, 'In Queue view, choose Voice errors and locate the sender and time.',
    panel('incident', 'Voice errors', 'list', [['Casey · 20:16', 'Speech could not be generated', 'stop'], ['Robin · 20:20', 'OBS playback problem', 'wait']])),
  beat(4, 'For a generation error, inspect the alert details and try the saved voice in Speech sandbox.',
    panel('incident', 'Casey · Visual alert only', 'card', [['Speech generation', 'Failed', 'stop']]),
    panel('speech', 'Speech sandbox', 'wave', [['Saved voice', 'Private voice test', 'active']])),
  beat(4, 'For an OBS playback problem, inspect the Browser Source and its audio meter in OBS.',
    panel('incident', 'Robin · Playback details', 'card', [['Generated audio', 'Ready', 'good'], ['OBS playback', 'Needs checking', 'wait']]),
    panel('obs', 'OBS audio mixer', 'screen', [['Browser Source', 'Check source and volume', 'active']])));

const keepRecording = advancedScene('queue-recordings', 'Keep a useful recording', 'board',
  beat(3, 'In Queue settings, expand Listen to or keep alert recordings.',
    panel('audio', 'Listen to or keep alert recordings', 'list', [['Casey', 'Available recording', 'active']])),
  beat(3, 'Listen to the recording and choose Keep recording to protect it from cleanup.',
    panel('audio', 'Alert recording', 'wave', [['Casey', 'Playing', 'active'], ['Keep recording', 'Kept', 'good']])),
  beat(4, 'Choose a retention period and save. Expired, unkept Live recordings can be removed.',
    panel('retention', 'Keep generated Live audio', 'form', [['Retention period', '7 days'], ['Save queue settings', 'Saved', 'good']])));

const defaultVoice = scene('default-reader', 'Choose a voice for ordinary donations', 'route',
  beat(3, 'In Voice Rules, choose a saved profile under Default voice.',
    panel('voice', 'Default voice', 'form', [['Saved profile', 'Alex', 'active'], ['Alternative', 'No voice · visual alerts only']])),
  beat(3, 'Choose Save changes to use this voice on new alerts.',
    panel('voice', 'Alert settings', 'form', [['Default voice', 'Alex'], ['Save changes', 'Saved', 'good']])),
  beat(4, 'An incoming donation that matches no special rule uses this reader.',
    panel('donation', 'Incoming donation', 'card', [['Robin', '£5 · Good luck!']]),
    panel('voice', 'Default voice', 'wave', [['Reader', 'Alex', 'good'], ['Reads', 'Good luck!']])));

const visualOnly = scene('visual-only', 'Start with a visual alert', 'canvas',
  beat(3, 'If you do not have a saved voice, choose No voice · visual alerts only.',
    panel('voice', 'Default voice', 'form', [['Default voice', 'No voice · visual alerts only', 'active']])),
  beat(4, 'When there are no voice rules, save any changes and confirm the visual-only setup.',
    panel('voice', 'Voice Rules', 'form', [['Use visual alerts only for stream setup', 'Checked', 'good']])),
  beat(3, 'The overlay can display donations while you prepare a voice later.',
    panel('overlay', 'Donation overlay', 'overlay', [['Robin · £5', 'Good luck!'], ['Spoken voice', 'Off']])));

const intro = scene('intro-sound', 'Play an intro before the voice', 'timeline',
  beat(4, 'Under Sound before speech, choose Upload WAV sound. Use an uncompressed WAV up to 10 seconds and 4 MB.',
    panel('intro', 'Sound before speech', 'form', [['Upload WAV sound', 'Chime.wav · 2 seconds', 'active']])),
  beat(4, 'In Preview and manage sounds, listen, adjust Intro volume, and choose Save sound volume.',
    panel('intro', 'Preview and manage sounds', 'wave', [['Library sound', 'Chime'], ['Intro volume', '35%'], ['Save sound volume', 'Saved', 'good']])),
  beat(4, 'Choose Chime as the Default alert sound and save changes. The intro plays once before the speech.',
    panel('intro', 'Default alert sound', 'form', [['Chime', '2 seconds', 'good']]),
    panel('voice', 'Alex', 'wave', [['Then reads', 'Good luck!', 'active']])));

const threshold = scene('threshold-routing', 'Route either side of an amount threshold', 'compare',
  beat(3, 'Keep a default voice and overlay style for amounts below your first rule.',
    panel('base', 'Default voice', 'form', [['Voice', 'Alex'], ['Default overlay style', 'Current base style']])),
  beat(4, 'Choose Add rule. Set Minimum amount to 10 and choose a different reader and style.',
    panel('rule', 'Donation amount rules', 'form', [['Minimum amount', '10', 'active'], ['Voice', 'Jamie'], ['Overlay style', 'Spotlight']])),
  beat(4, 'Save changes and compare two donations. The minimum includes the exact amount.',
    panel('base', 'Robin · £9', 'card', [['Voice', 'Alex'], ['Overlay', 'Current base style']]),
    panel('rule', 'Casey · £10', 'card', [['Voice', 'Jamie', 'good'], ['Overlay', 'Spotlight', 'good']])));

const priority = scene('rule-priority', 'See which matching rule wins', 'route',
  beat(4, 'Narrow a rule with Command or User tier. Only donations meeting its conditions qualify.',
    panel('rules', 'Donation amount rules', 'form', [['Rule 1', 'Minimum 10 · subscriber'], ['Rule 2', 'Minimum 25 · !cheer']])),
  beat(4, 'If a subscriber gives £25 and starts with !cheer, both rules match. The highest matching minimum wins.',
    panel('example', 'Donation', 'card', [['Casey · subscriber', '£25 · !cheer Nice play!']]),
    panel('rules', 'Matching rules', 'list', [['Rule 1 · minimum 10', 'Matched'], ['Rule 2 · minimum 25', 'Chosen', 'good']])),
  beat(4, 'If matching rules have the same minimum, the earlier rule wins. Test your boundary amounts after saving.',
    panel('rules', 'Two matching rules at 25', 'list', [['First matching rule', 'Chosen', 'good'], ['Later matching rule', 'Skipped']])));

const tierTiming = scene('rule-timing', 'Give a matching tip its own sound and timing', 'timeline',
  beat(3, 'Under the amount rule, set Alert sound, Display time and Gap after.',
    panel('tier', 'Minimum amount · 25', 'form', [['Alert sound', 'Chime'], ['Display time (seconds)', '8'], ['Gap after (seconds)', '2']])),
  beat(4, 'Save changes. A matching donation plays the chosen intro before its voice.',
    panel('tier', 'Casey · £25', 'list', [['Intro', 'Chime', 'active'], ['Voice', 'Jamie'], ['Display time', 'At least 8 seconds']])),
  beat(3, 'The gap after this alert follows its rule. Empty timing fields use your queue settings.',
    panel('tier', 'Delivery order', 'list', [['Casey', 'Finished', 'good'], ['Gap after', '2 seconds', 'wait'], ['Next eligible alert', 'Waiting']])));

const elements = scene('elements-auth', 'Connect a StreamElements channel', 'route',
  beat(3, 'Choose StreamElements and open Where to find StreamElements connection details.',
    panel('provider', 'Connections', 'list', [['StreamElements', 'Disconnected', 'active'], ['Streamlabs', 'Disconnected']])),
  beat(4, 'In the StreamElements dashboard, copy the Account ID into Channel ID. For JWT, copy the token under Show Secrets.',
    panel('account', 'StreamElements account', 'card', [['Account ID', 'Example channel'], ['JWT', '••••••••']]),
    panel('provider', 'StreamElements', 'form', [['Channel ID', 'Example channel', 'active'], ['Connection token', '••••••••']])),
  beat(4, 'Choose Connect StreamElements and wait for the provider to confirm authentication.',
    panel('provider', 'StreamElements', 'form', [['Connect StreamElements', 'Requested', 'good'], ['Provider status', 'Connecting', 'wait']])),
  beat(3, 'Check the provider status and Alert delivery before accepting real tips.',
    panel('provider', 'Provider readiness', 'list', [['StreamElements', 'Connected', 'good'], ['Alert delivery', 'Ready', 'good']])));

const labs = scene('labs-auth', 'Connect a Streamlabs account', 'route',
  beat(3, 'Choose Streamlabs and open Where to find Streamlabs connection details.',
    panel('provider', 'Connections', 'list', [['StreamElements', 'Disconnected'], ['Streamlabs', 'Disconnected', 'active']])),
  beat(4, 'In the Streamlabs dashboard, open Settings, API Settings, then API Tokens. Copy the Socket API token.',
    panel('account', 'Streamlabs dashboard', 'list', [['Settings', 'API Settings'], ['API Tokens', 'Socket API token', 'active']]),
    panel('provider', 'Streamlabs', 'form', [['Socket API token', '••••••••']])),
  beat(4, 'Choose Connect Streamlabs. Authentication can take a moment.',
    panel('provider', 'Streamlabs', 'form', [['Connect Streamlabs', 'Requested', 'good'], ['Provider status', 'Connecting', 'wait']])),
  beat(3, 'Once Streamlabs is connected and delivery is ready, new donations follow your saved rules.',
    panel('provider', 'Provider readiness', 'list', [['Streamlabs', 'Connected', 'good'], ['Alert delivery', 'Ready', 'good']])));

function providerStatus(provider: 'StreamElements' | 'Streamlabs') {
  return scene(provider.toLowerCase() + '-state', 'Check ' + provider + ' delivery', 'board',
    beat(3, 'Read both the connection status and the delivery status.',
      panel('connection', 'Provider readiness', 'list', [[provider, 'Connected', 'good'], ['Alert delivery', 'Recovering', 'wait']])),
    beat(4, 'If delivery needs attention, read its message. Refresh provider connections to check again.',
      panel('connection', provider, 'card', [['Alert delivery', 'Retrying', 'wait'], ['Refresh provider connections', 'Check current status', 'active']])),
    beat(4, 'When delivery is ready, look for the next accepted tip on the Dashboard.',
      panel('connection', 'Provider readiness', 'list', [[provider, 'Connected', 'good'], ['Alert delivery', 'Ready', 'good']]),
      panel('received', 'Latest donations', 'list', [['Robin', '£5 · Good luck!', 'good']])));
}

const checkRequest = scene('unconfirmed-connection', 'Recover after a lost connection response', 'route',
  beat(3, 'If Mymio cannot confirm your request, choose Check connection status.',
    panel('status', 'Connections', 'card', [['Request', 'Unconfirmed', 'wait'], ['Check connection status', 'Selected', 'active']])),
  beat(4, 'Use the refreshed status to decide what to do next. A confirmed connection needs no second request.',
    panel('status', 'Provider status', 'list', [['Authenticated account', 'Connected', 'good']]),
    panel('next', 'Alert delivery', 'card', [['Connected and ready', 'Watch for incoming tips', 'good']])),
  beat(4, 'If you disconnect or close Mymio, enter your provider credentials again when you want to reconnect.',
    panel('status', 'After Disconnect', 'card', [['Provider', 'Disconnected'], ['Connection token', 'Forgotten']])));

const counters = advancedScene('provider-counters', 'Trace what happened to a provider event', 'compare',
  beat(3, 'In Advanced view, read the delivery counters and the last event time on the provider card.',
    panel('counts', 'Provider activity', 'list', [['Alerts accepted', '4'], ['Blocked by your filters', '1'], ['Duplicates ignored', '0']])),
  beat(4, 'An accepted tip can still be waiting for review. Follow the sender in Review queue.',
    panel('counts', 'Provider activity', 'list', [['Alerts accepted', '5', 'good'], ['Last event', '20:16']]),
    panel('queue', 'Messages under review', 'list', [['Casey · 20:16', 'Needs approval', 'wait']])),
  beat(4, 'A duplicate may increment Duplicates ignored without adding a second alert.',
    panel('counts', 'Provider activity', 'list', [['Alerts accepted', '5'], ['Duplicates ignored', '1', 'active']]),
    panel('queue', 'Messages under review', 'list', [['Casey · 20:16', 'One alert', 'wait']])));

const checklist = scene('setup-checklist', 'Complete stream setup in order', 'timeline',
  beat(3, 'Open Setup checklist and choose the first unchecked task.',
    panel('steps', 'Stream setup', 'list', [['Choose alert voice', 'Next', 'active'], ['Check message rules', 'Upcoming'], ['Add source in OBS', 'Upcoming']])),
  beat(4, 'Choose a reader or confirm a visual-only setup. Review your saved message rules.',
    panel('steps', 'Stream setup', 'list', [['Choose alert voice', 'Checked', 'good'], ['Check message rules', 'Checked', 'good'], ['Add source in OBS', 'Next', 'active']])),
  beat(4, 'Add the saved source to OBS and confirm it. While off air, send a test and verify it in OBS.',
    panel('steps', 'Stream setup', 'list', [['Add source in OBS', 'Checked', 'good'], ['Check a test alert', 'Checked', 'good'], ['Connect donations', 'Next', 'active']])),
  beat(4, 'Connect a provider when you are ready for real tips. Return to the checklist to see the result.',
    panel('steps', 'Stream setup checked', 'meter', [['Setup steps', '5 of 5 ready', 'good']], {level:100})));

const restoredSetup = scene('resume-setup', 'Resume setup after a change', 'board',
  beat(3, 'On a returning stream, open Setup checklist to find the next task for the current settings.',
    panel('progress', 'Stream setup', 'list', [['Choose alert voice', 'Checked', 'good'], ['Check message rules', 'Checked', 'good'], ['Check a test alert', 'Needs checking', 'wait']])),
  beat(4, 'If there are unsaved design or rule changes, close the checklist and save them first.',
    panel('draft', 'Shared alert settings', 'form', [['Unsaved design or rules', 'Save changes', 'active']])),
  beat(4, 'Check the current saved design with a fresh off-air test. Confirm the result after watching it.',
    panel('progress', 'Check a test alert', 'list', [['Current settings', 'Fresh test sent'], ['I checked this test alert in OBS', 'Checked', 'good']])));

const sceneWait = scene('prepared-scene-wait', 'Recognize an alert waiting for OBS', 'timeline',
  beat(3, 'A scene rule can pause upcoming alerts even when the speech is ready.',
    panel('delivery', 'Alert queue', 'list', [['Casey', 'Prepared alert is waiting', 'wait'], ['OBS scene', 'Break']])),
  beat(4, 'Check the OBS connection or scene rules to understand why delivery is paused.',
    panel('scene', 'OBS scene rules', 'list', [['Break', 'Pause upcoming alerts', 'wait']]),
    panel('delivery', 'Alert queue', 'card', [['Casey', 'Generated audio ready', 'good']])),
  beat(4, 'When the scene permits delivery and the queue resumes, the prepared audio can play.',
    panel('scene', 'OBS program scene', 'screen', [['Current scene', 'Gameplay', 'good']]),
    panel('delivery', 'Alert queue', 'wave', [['Casey', 'In delivery', 'active']])));

const clear = scene('clear-pending', 'Understand Clear pending alerts', 'compare',
  beat(3, 'Clear pending alerts opens a confirmation that includes messages awaiting approval.',
    panel('waiting', 'Pending alerts', 'list', [['Casey', 'Needs approval', 'wait'], ['Robin', 'Queued', 'wait']]),
    panel('onair', 'Active alert', 'card', [['Jules', 'In delivery', 'active']])),
  beat(4, 'Check the count before deciding. Newly arrived pending alerts are included when you confirm.',
    panel('waiting', 'Confirm clearing pending alerts', 'form', [['Reject all pending alerts', 'Reject waiting messages', 'stop'], ['Cancel queue clear', 'Keep them']])),
  beat(3, 'Cancel keeps the pending alerts. Confirming rejects them and preserves the current alert, contribution history and goals.',
    panel('waiting', 'Example after confirmation', 'list', [['Casey', 'Rejected', 'stop'], ['Robin', 'Rejected', 'stop']]),
    panel('onair', 'Active alert', 'card', [['Jules', 'Still in delivery', 'active']])));

const prepareNext = advancedScene('prepare-next', 'Prepare the next voice while an alert plays', 'timeline',
  beat(4, 'In Queue settings, turn on Prepare the next reviewed voice while an alert plays.',
    panel('queue', 'Queue settings', 'form', [['Prepare the next reviewed voice', 'On', 'active'], ['Maximum pending alerts', '20']])),
  beat(4, 'After saving, one approved alert can prepare early. It keeps its position in the queue.',
    panel('current', 'On air', 'wave', [['Casey', 'Playing', 'active']]),
    panel('next', 'Up next', 'wave', [['Robin', 'Preparing speech', 'wait']])),
  beat(4, 'Live caption timing lets you choose between closer word alignment and a quicker start.',
    panel('queue', 'Live caption timing', 'form', [['Match words to the recording', 'Precise timing'], ['Start sooner with approximate timing', 'Faster preparation']])));

const recoverVoice = scene('recover-reader', 'Resolve an unavailable reader', 'route',
  beat(4, 'A missing saved profile appears as Unavailable default voice. Open Manage voices to inspect your profiles.',
    panel('reader', 'Voice Rules', 'form', [['Default voice', 'Unavailable default voice', 'stop'], ['Manage voices', 'My Voices', 'active']])),
  beat(4, 'Choose an available default voice or select visual alerts only before saving.',
    panel('reader', 'Default voice', 'form', [['Alex', 'Available', 'good'], ['No voice · visual alerts only', 'Available']])),
  beat(3, 'Save changes. If checking the voice files failed, choose Check saved voice files again.',
    panel('reader', 'Saved voice files', 'card', [['Check saved voice files again', 'Retry the check', 'active']])));

const styleTakes = advancedScene('voice-styles', 'Check available speaking styles', 'compare',
  beat(4, 'Speaking styles for Live shows how many transcribed styles the selected reader has.',
    panel('voice', 'Speaking styles for Live', 'list', [['Alex', '2 recorded styles'], ['Everyday', 'Recorded'], ['Excited', 'Recorded']])),
  beat(4, 'Choose Try styles privately to hear how the performed takes change the same message.',
    panel('everyday', 'Everyday take', 'wave', [['Alex', 'We won the round.']]),
    panel('excited', 'Excited take', 'wave', [['Alex', 'We won the round!', 'active']])),
  beat(3, 'Choose Record or manage styles to add another performed sample in My Voices.',
    panel('voice', 'Speaking styles for Live', 'form', [['Record or manage styles', 'My Voices', 'active'], ['Automatic style settings', 'Settings']])));

export const liveStories: Record<string, StreamerStory> = {
  'streamer-dashboard': story('Follow a donation', dashboard, history, contributions, createGoal, supporterWidget, totalWidget),
  'streamer-first-alert': story('Try your first donation', privateTest, checklist),
  'streamer-dashboard-held': story('Handle a held alert', dashboard, review, pauseDelivery),
  'streamer-obs-test': story('Check an alert in OBS', liveTest, unconfirmedTest),
  'streamer-goal': story('Show a donation goal', createGoal, publishGoal, pauseGoal),
  'streamer-dashboard-recent-supporter': story('Display the latest supporter', supporterWidget),
  'streamer-dashboard-contribution-total': story('Show a contribution total', totalWidget),
  'streamer-checklist': story('Follow the stream setup checklist', checklist, restoredSetup),
  'streamer-queue': story('Review an incoming alert', review, queueTimeline, reviewPolicy, pauseDelivery, timing),
  'streamer-queue-pending': story('Follow the alerts waiting to play', queueTimeline, pauseDelivery, sceneWait),
  'streamer-queue-activity': story('Track an alert through the queue', queueTimeline, clear, keepRecording),
  'streamer-voice-errors': story('Find out why an alert was silent', audioErrors, sceneWait, keepRecording),
  'streamer-queue-settings': story('Choose how alerts wait and play', reviewPolicy, timing, prepareNext, keepRecording),
  'streamer-voice-rules': story('Choose who reads donations', defaultVoice, intro, visualOnly, recoverVoice),
  'streamer-amount-rules': story('Give different tips different voices', threshold, priority, tierTiming, defaultVoice, intro, styleTakes, recoverVoice),
  'streamer-connect-elements': story('Connect StreamElements donations', elements, providerStatus('StreamElements'), counters),
  'streamer-connect-labs': story('Connect Streamlabs donations', labs, providerStatus('Streamlabs'), counters),
  'streamer-provider-status': story('Check a donation connection', checkRequest, counters),
  'streamer-elements-status': story('Check StreamElements delivery', providerStatus('StreamElements'), counters, checkRequest),
  'streamer-labs-status': story('Check Streamlabs delivery', providerStatus('Streamlabs'), counters, checkRequest),
};

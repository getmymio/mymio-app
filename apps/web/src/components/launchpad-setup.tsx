'use client';

import {appUrl} from '@/lib/application';
import {AddonSetupSteps} from './addon-setup-steps';
import {LaunchpadDialog} from './launchpad-device';

export function LaunchpadSetup({ready, obsConnected, canEditBoard, onClose, onBoard, onDevices, onQueue}: {
  ready: boolean;
  obsConnected: boolean;
  canEditBoard: boolean;
  onClose: () => void;
  onBoard: () => void;
  onDevices: () => void;
  onQueue: () => void;
}) {
  const boardLabel = canEditBoard ? 'Edit board' : 'Open board';
  const openBoard = <button type="button" className="button primary" onClick={onBoard}>{boardLabel}</button>;
  return <LaunchpadDialog title="Launchpad setup and guide" onClose={onClose}>
    <AddonSetupSteps onClose={onClose} tasks={[
      {
        id: 'board', title: 'Build a button board', summary: 'Start with a preset and make it your own.',
        steps: [
          {title: 'Choose a board', detail: 'Each board holds its own buttons. Mark a button as sticky to use it on every board.'},
          {title: 'Add a preset', detail: 'Choose Add button in edit mode. Pick a preset or open the editor to change its actions and label.'},
          {title: 'Choose how it responds', detail: 'Press runs one action. Toggle moves through states, momentary restores on release, and prompt asks for input before running.'},
        ],
        status: <p className="addon-setup-status" role="status">{ready ? 'Connected to your board on this computer.' : 'Connect to Mymio before adding or running buttons.'}</p>,
        action: openBoard,
      },
      {
        id: 'obs', title: 'Control OBS', summary: 'Switch scenes or control a source from the board.',
        steps: [
          {title: 'Connect OBS', detail: 'Open OBS Studio and confirm its WebSocket connection under Streamer → Connections.'},
          {title: 'Set the target', detail: 'Add an OBS preset and choose the exact scene or source you want to control. For a Larynx-FX action, add the filter to the audio source first.'},
          {title: 'Run a private check', detail: 'Test on an off-air scene to check the button and confirm the result in OBS.'},
        ],
        status: <p className="addon-setup-status" role="status">{!ready ? 'Connect Launchpad to check OBS.' : obsConnected ? 'OBS is connected.' : 'OBS is disconnected.'}</p>,
        action: obsConnected ? openBoard : <a className="button primary" href={appUrl('live','/streamer/?tab=connections')} onClick={onClose}>Open OBS connections</a>,
      },
      {
        id: 'pair', title: 'Pair a phone or tablet', summary: 'Use the board from another device on the same network.',
        steps: [
          {title: 'Open Devices', detail: 'Turn on Wi-Fi sharing on your streaming computer when you’re ready to pair.'},
          {title: 'Choose a role', detail: 'Use Operator for board controls or Moderator for the queue and chat actions allowed for that role.'},
          {title: 'Enter the code', detail: 'Open the address displayed in Devices and enter its six-digit pairing code. Keep Mymio running on the streaming computer.'},
        ],
        action: <button type="button" className="button primary" onClick={onDevices}>Open Devices</button>,
      },
      {
        id: 'queue', title: 'Review live alerts', summary: 'Check what is waiting, held or already played.',
        steps: [
          {title: 'Open Queue', detail: 'Waiting shows staged alerts. Needs review shows messages held for a streamer or moderator.'},
          {title: 'Listen or review the message', detail: 'Approve or reject an alert after checking it. Approved alerts play according to your delivery settings.'},
          {title: 'Check delivery', detail: 'Pause delivery when you need time to review. Use Quick Controls for saved voices, personas and other stream controls.'},
        ],
        action: <button type="button" className="button primary" onClick={onQueue}>Open Queue</button>,
      },
    ]}/>
  </LaunchpadDialog>;
}

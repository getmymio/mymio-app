# Mymio Chat Lens browser companion

Read live chat from a Twitch, YouTube, or Kick page you are viewing. Chat Lens runs on the same computer as Mymio.

1. In Chrome or Edge, open **Manage extensions** and turn on **Developer mode**.
2. Choose **Load unpacked** and select the extracted folder containing `manifest.json`.
3. Open **Chat Lens** in Mymio and copy its pairing code.
4. Open a live stream and show its chat. Click **Mymio Chat Lens** in the browser toolbar, paste the code, and click **Start reading**. Allow the local Mymio connection when prompted.
5. Return to Chat Lens in Mymio for highlights. Choose **Stop reading** in the browser pop-up whenever you are done.

If the message list is still waiting with chat visible, try the platform’s **Popout chat** option and start from that tab. Some chat layouts and browser add-ons change how messages are rendered. Moving to another channel or closing the captured tab stops the reader.

The companion reads the newest visible chat messages in the tab you choose and sends bounded batches to Mymio at `http://127.0.0.1:8765`. It requests tab access only when you use its toolbar action. It keeps the pairing code in browser session memory while reading. Chat Lens never posts messages or reads credentials.

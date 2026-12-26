'use client';

import { useMemo } from 'react';
import { Check } from 'lucide-react';
import { type ChatReplay, type ChatScan, type Config, type TwitchSignal } from '@/lib/studio-clip-farm';
import { videoTime } from '@/lib/studio-video';
import { ChatSource, EmoteCount, type useReplay } from './studio-clip-chat';

const reactions: Record<TwitchSignal, string> = {
  activity: 'Activity spikes',
  hype: 'Hype',
  laughter: 'Laughter',
  surprise: 'Surprise',
  clip: 'Clip requests',
  custom: 'Custom words',
};

export function newScan(mode: ChatScan['mode']): ChatScan {
  return {
    mode,
    version: '',
    offset: 0,
    delay: 3,
    min_viewers: 2,
    signals: ['activity', 'hype', 'laughter', 'surprise', 'clip'],
    phrases: [],
  };
}

export function scanIssue(scan: ChatScan, data: ReturnType<typeof useReplay>['data'], duration: number) {
  if (!scan.version || scan.version !== data?.version || !data.entries.some((m) => m.platform === 'twitch'))
    return 'Choose Twitch messages for this recording to find clips.';
  if (
    !data.entries.some(
      (m) => m.platform === 'twitch' && m.time + scan.offset >= 0 && m.time + scan.offset < duration
    )
  )
    return 'Chat sync puts all Twitch messages outside this recording. Adjust the offset.';
  if (!scan.signals.length) return 'Select at least one chat reaction.';
  if (scan.signals.includes('custom')) {
    const phrases = scan.phrases.map((p) => p.trim()).filter(Boolean);
    if (!phrases.length) return 'Enter chat keywords or turn off Custom words.';
    if (phrases.length > 30 || phrases.some((p) => p.length > 60))
      return 'Use up to 30 chat keywords of 60 characters each.';
  }
  if (!Number.isInteger(scan.min_viewers) || scan.min_viewers < 1 || scan.min_viewers > 50)
    return 'Choose between 1 and 50 viewers.';
  if (scan.delay < 0 || scan.delay > 30) return 'Use a reaction delay between 0 and 30 seconds.';
  return '';
}

export function TwitchPanel({
  source,
  duration,
  feed,
  scan,
  chat,
  update,
  issue,
}: {
  source: string;
  duration: number;
  feed: ReturnType<typeof useReplay>;
  scan: ChatScan;
  chat?: ChatReplay | null;
  update: (patch: Partial<Config>) => void;
  issue: string;
}) {
  const data = feed.data;
  const rows = useMemo(() => data?.entries.filter((row) => row.platform === 'twitch') ?? [], [data]);
  const aligned = useMemo(
    () => rows.filter((m) => m.time + scan.offset >= 0 && m.time + scan.offset < duration),
    [rows, scan.offset, duration]
  );
  const mixed = rows.length !== data?.entries.length;
  const active = !!rows.length && scan.version === data?.version;
  const visible = !!chat && chat.version === scan.version;
  const change = (patch: Partial<ChatScan>) => update({ chat_scan: { ...scan, ...patch } });
  function attach(version: string) {
    const offset = version === chat?.version ? chat.offset : 0;
    update({
      chat_scan: { ...scan, version, offset },
      ...(visible && { chat: { ...chat, version, offset } }),
    });
  }
  return (
    <div className="cf-replay cf-twitch">
      <p>
        {scan.mode === 'only'
          ? 'Find highlights from viewer reactions without transcribing the recording.'
          : 'Find extra moments in chat and boost recording highlights when viewers react.'}
      </p>
      {active && data && (
        <div className="cf-chat-status" role="status">
          <b>
            {aligned.length} Twitch {aligned.length === 1 ? 'message' : 'messages'}
          </b>{' '}
          {!!aligned.length && (
            <>
              · {videoTime(aligned[0].time + scan.offset)} –{' '}
              {videoTime(aligned[aligned.length - 1].time + scan.offset)}
            </>
          )}
          {data.skipped > 0 && (
            <small>Skipped {data.skipped} unrelated, invalid or out-of-range messages.</small>
          )}
          {data.notice && <small>{data.notice}</small>}
          <EmoteCount images={feed.emotes}/>
        </div>
      )}
      {!active && data?.version && !!rows.length && !feed.loading && (
        <button onClick={() => attach(data.version)}>Use saved Twitch chat · {rows.length} messages</button>
      )}
      <ChatSource
        source={source}
        feed={feed}
        active={active}
        twitchOnly
        attach={(snapshot) => attach(snapshot.version)}
        onClear={() => update({ chat_scan: { ...scan, version: '', offset: 0 }, chat: null })}
      />
      {active && (
        <>
          <h4>What counts as a reaction?</h4>
          <div className="cf-row cf-wrap cf-chips" role="group" aria-label="Twitch reactions">
            {(Object.keys(reactions) as TwitchSignal[]).map((signal) => {
              const on = scan.signals.includes(signal);
              return (
                <button
                  key={signal}
                  aria-pressed={on}
                  onClick={() =>
                    change({
                      signals: on ? scan.signals.filter((s) => s !== signal) : [...scan.signals, signal],
                    })
                  }
                >
                  {on && <Check size={13} />}
                  {reactions[signal]}
                </button>
              );
            })}
          </div>
          {scan.signals.includes('custom') && (
            <label>
              Chat keywords · separate with commas
              <input
                aria-label="Chat keywords"
                value={scan.phrases.join(',')}
                placeholder="ale akcja, PogU"
                onChange={(e) => change({ phrases: e.target.value.split(',') })}
              />
            </label>
          )}
          <div className="cf-row cf-numbers">
            <label>
              Minimum viewers
              <input
                type="number"
                min={1}
                max={50}
                value={scan.min_viewers || ''}
                onChange={(e) => change({ min_viewers: +e.target.value })}
              />
            </label>
            <label>
              Reaction delay (s)
              <input
                type="number"
                min={0}
                max={30}
                step={0.5}
                value={scan.delay}
                onChange={(e) => change({ delay: +e.target.value })}
              />
            </label>
            <label>
              Chat sync (s)
              <input
                type="number"
                min={-14400}
                max={14400}
                step={0.1}
                value={scan.offset}
                onChange={(e) => {
                  const offset = Math.min(14400, Math.max(-14400, +e.target.value));
                  update({ chat_scan: { ...scan, offset }, ...(visible && { chat: { ...chat, offset } }) });
                }}
              />
            </label>
          </div>
          <small>
            Counts different viewers within 6 seconds. Set 1 for a single !clip request. The delay moves the
            suggested moment earlier. If messages arrive too early, increase Chat sync to move them later.
          </small>
          {aligned.length > 0 && aligned.length < scan.min_viewers && (
            <small role="alert">Too few messages for this minimum. Lower it or import a longer chat.</small>
          )}
          <label>
            <input
              type="checkbox"
              checked={visible}
              onChange={(e) =>
                update({
                  chat: e.target.checked
                    ? {
                        version: scan.version,
                        offset: scan.offset,
                        position: 'bottom-left',
                        style: 'twitch',
                        count: 4,
                        hold: 15,
                        anonymous: false,
                      }
                    : null,
                })
              }
            />
            {mixed ? 'Show all platforms in clips' : 'Show Twitch chat in clips'}
          </label>
          {mixed && (
            <small>
              Only Twitch messages affect the scan. Replay includes all platforms in this saved chat.
            </small>
          )}
          {visible && <small>Adjust appearance and timing in Chat replay.</small>}
          {chat && !visible && (
            <small>A different chat is on for export. Checking this box will replace it.</small>
          )}
        </>
      )}
      {issue && !feed.loading && !feed.error && <small role="status">{issue}</small>}
    </div>
  );
}

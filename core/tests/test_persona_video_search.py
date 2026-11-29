from datetime import datetime, timezone
import json

from mymio_heart import persona_video_search as videos


NOW = datetime(2026, 11, 26, tzinfo=timezone.utc)


def _video(identifier, title, **metadata):
    return {'ie_key': 'Youtube', 'id': identifier, 'title': title, **metadata}


def test_keyword_search_uses_title_and_description_from_any_channel(monkeypatch):
    entries = [
        _video('abcdefghijk', 'Wyniki turnieju szachowego', channel='Rift Legends'),
        _video('lmnopqrstuv', 'Rozmowa z organizatorami', channel='Broadcast Review',
               description='Kulisy Rift Legends.\nBiznes: contact@example.com\n► / talk\nPrivate contact: example\n'
                           'DC: example\nSubskrybuj nas!\n🐟 Daily morning streams\nhttps...\nhttps://example.com'),
        _video('ABCDEFGHIJK', 'Rift Legends playoff dates', channel='Esports desk',
               description='Organizatorzy omówili terminarz.', upload_date='20261124'),
        _video('LMNOPQRSTUV', 'Rift Legends 2024 recap', upload_date='20241124'),
        _video('12345678901', 'Rift Legends', ie_key='YoutubeTab'),
        _video('12345678902', 'Rift Legends', availability='subscriber_only'),
    ]
    writes = []

    def run(args, *, timeout, max_output):
        writes.append(args)
        assert 0 < timeout <= videos.LOOKUP_SECONDS and max_output <= 192 * 1024
        return json.dumps({'entries': entries}, ensure_ascii=False)

    monkeypatch.setattr(videos, 'runtime_python', lambda _: 'managed-python')
    monkeypatch.setattr(videos, 'run_process', run)
    rows = videos.search(object(), 'pl', 'Rift Legends', now=NOW)
    assert [row['publisher'] for row in rows] == ['Esports desk', 'Broadcast Review']
    assert rows[0]['published_at'] == '2026-11-24'
    assert rows[1]['excerpt'] == 'Kulisy Rift Legends.' and rows[1]['published_at'] is None
    assert len(writes) == 1
    assert writes[0][0] == 'managed-python' and writes[0][-1] == 'ytsearch8:Rift Legends'
    assert {'--ignore-config', '--no-plugin-dirs', '--skip-download', '--flat-playlist'} <= set(writes[0])


def test_dispute_topic_rejects_videos_mentioning_only_one_party():
    rows = videos._matches([
        _video('abcdefghijk', 'Nervarien komentuje nową dramę'),
        _video('lmnopqrstuv', 'Rozmowa o Worlds', description='Bunkier nadaje.'),
        _video('ABCDEFGHIJK', 'Nervarien odpowiada', description='Omówienie sporu z Bunkrem.'),
    ], 'dramy esportowej Nervarienem Bunkrem', 'pl', NOW)
    assert [row['url'] for row in rows] == ['https://www.youtube.com/watch?v=ABCDEFGHIJK']


def test_resolves_missing_descriptions_for_relevant_video_only(monkeypatch):
    requests = []
    fallback_url = 'https://www.youtube.com/watch?v=abcdefghijk'

    def get_metadata(python, args, timeout):
        requests.append((args[-1], timeout))
        if args[-1].startswith('ytsearch8:'):
            return {'entries': [
                _video('abcdefghijk', 'Rift Legends playoff dates'),
                _video('lmnopqrstuv', 'New Hearthstone cards'),
            ]}
        assert args[-1] == fallback_url and '--no-playlist' in args
        return {'id': 'abcdefghijk', 'channel': 'Esports desk',
                'description': 'The league announced the playoff dates during its broadcast.',
                'upload_date': '20261124'}

    monkeypatch.setattr(videos, 'runtime_python', lambda _: 'managed-python')
    monkeypatch.setattr(videos, '_metadata', get_metadata)
    rows = videos.search(object(), 'en', 'Rift Legends', now=NOW)
    assert [url for url, _ in requests] == ['ytsearch8:Rift Legends', fallback_url]
    assert all(0 < timeout <= videos.LOOKUP_SECONDS for _, timeout in requests)
    assert rows[0]['publisher'] == 'Esports desk' and rows[0]['published_at'] == '2026-11-24'
    assert rows[0]['excerpt'] == 'The league announced the playoff dates during its broadcast.'

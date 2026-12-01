from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart import facecast_game
from mymio_heart.facecast_game import FacecastGame, GameSettings, ShotOutcome, level_progress, router
from mymio_heart.stream_intelligence import identity


BASE = '/api/facecast/game'
HEADERS = {'X-Mymio-Launchpad': '1'}
PRIMARY = 'primary-facecast-renderer-id'
OTHER = 'another-facecast-renderer-id'


def sample(game, shot, user='StreamerFan', source='twitch', account='viewer-12', effect='tomato', test=False):
    channel_points = source == 'twitch'
    interaction = {'id': shot, 'source': 'channel_points' if channel_points else 'donation', 'effect': effect}
    item = {'id': shot, 'user': user, 'source': source, 'is_test': test}
    if channel_points:
        item['_facecast_viewer_id'] = account
    else:
        item['_viewer_identity'] = identity(source, user, account)
    return game.register(interaction, item)


def outcome(shot, ticket, result='hit', renderer=PRIMARY):
    return {'interaction_id': shot, 'renderer_id': renderer, 'token': ticket['token'], 'result': result}


@pytest.fixture
def surface(tmp_path):
    app = FastAPI()
    game = app.state.facecast_game = FacecastGame(tmp_path / 'facecast' / 'game.sqlite3')
    changes = []

    async def publish(event):
        changes.append(event)

    app.state.events = SimpleNamespace(publish=publish)
    app.include_router(router)
    with TestClient(app, client=('127.0.0.1', 50001)) as client:
        yield app, game, changes, client


@pytest.mark.parametrize(('hits', 'expected'), [(0, (1, 0, 3)), (2, (1, 2, 3)), (3, (2, 0, 4)),
                                                 (7, (3, 0, 5)), (11, (3, 4, 5)), (12, (4, 0, 6)),
                                                 (18, (5, 0, 7))])
def test_level_cost_increases_from_exact_base(hits, expected):
    assert level_progress(hits) == expected


def test_only_settled_hits_count_and_keep_viewer_identity(surface):
    app, game, changes, client = surface
    assert not game.path.exists()
    assert client.get(BASE + '/settings').json() == {'enabled': False, 'mode': 'frags'}
    assert not sample(game, 'disabled')
    assert client.post(BASE + '/renderer', json={'renderer_id': PRIMARY}, headers=HEADERS).json() == {'primary': False}
    assert client.put(BASE + '/settings', headers=HEADERS, json={'enabled': True, 'mode': 'level'}).status_code == 200
    assert not sample(game, 'private', test=True)
    assert not sample(game, 'unsupported', effect='confetti')
    assert not sample(game, 'anonymous', user='Anonymous', source='local', account=None)

    assert client.post(BASE + '/renderer', json={'renderer_id': PRIMARY}, headers=HEADERS).json() == {'primary': True}
    assert client.post(BASE + '/renderer', json={'renderer_id': OTHER}, headers=HEADERS).json() == {'primary': False}
    one = sample(game, 'one')
    assert one and not sample(game, 'one')
    assert client.post(BASE + '/outcome', headers=HEADERS, json=outcome('one', one, renderer=OTHER)).status_code == 409
    unknown = outcome('one', {'token': '0' * 48})
    assert client.post(BASE + '/outcome', headers=HEADERS, json=unknown).status_code == 404
    assert client.post(BASE + '/outcome', headers=HEADERS, json=outcome('one', one)).json() == {'resolved': True, 'counted': True}
    assert client.post(BASE + '/outcome', headers=HEADERS, json=outcome('one', one, 'miss')).json() == {'resolved': True, 'counted': True}
    for shot, result, user in [('two', 'miss', 'StreamerFan'), ('three', 'blocked', 'StreamerFan'),
                               ('four', 'hit', 'NewName'), ('five', 'hit', 'NewName')]:
        ticket = sample(game, shot, user=user)
        assert client.post(BASE + '/outcome', headers=HEADERS, json=outcome(shot, ticket, result)).json() == {
            'resolved': True, 'counted': result == 'hit'}

    board = client.get(BASE + '/leaderboard')
    assert board.headers['Cache-Control'] == 'no-store'
    assert board.json()['mode'] == 'level'
    assert board.json()['total_players'] == 1
    score, = board.json()['players']
    assert score == {'id': identity('twitch', 'NewName', 'viewer-12', accepted_providers=('twitch',))['key'], 'user': 'NewName', 'platform': 'twitch',
                     'level': 2, 'hits_in_level': 0, 'hits_for_next_level': 4, 'frags': 3, 'rank': 1}
    assert client.get(BASE + '/players/' + score['id']).json() == score
    assert client.get(BASE + '/leaderboard?offset=1').json()['players'] == []
    hits = client.get(BASE + '/hits').json()['hits']
    assert {hit['interaction_id'] for hit in hits} == {'one', 'four', 'five'}
    assert all(hit['player_id'] == score['id'] and 'token' not in hit for hit in hits)
    assert changes == [{'type': 'facecast_game_changed'}] * 4

    # Settings and scores survive moving to a new in-memory application instance.
    app.state.facecast_game = FacecastGame(game.path)
    assert client.get(BASE + '/leaderboard').json() == board.json()
    assert client.get(BASE + '/hits').json()['hits'] == hits
    assert client.get(BASE + '/schema').json()['level']['increase_per_level_percent'] == 20


def test_toy_projectiles_are_discoverable_and_land_one_frag_each(surface):
    _, game, _, client = surface
    effects = (
        'splashgun', 'foamdart', 'paintsplat', 'slimeball', 'paperplane', 'sockball', 'snowball', 'candy-cane',
        'eggnog', 'snowball-barrage', 'coal',
    )
    assert set(effects) <= set(client.get(BASE + '/schema').json()['scoreable_effects'])
    game.save_settings(GameSettings(enabled=True))
    assert game.claim_renderer(PRIMARY)
    assert not sample(game, 'gift', effect='gift')
    for effect in effects:
        ticket = sample(game, effect, effect=effect)
        resolution = client.post(BASE + '/outcome', headers=HEADERS, json=outcome(effect, ticket))
        assert resolution.json() == {'resolved': True, 'counted': True}
        if effect == 'snowball-barrage':
            duplicate = client.post(BASE + '/outcome', headers=HEADERS, json=outcome(effect, ticket))
            assert duplicate.json() == resolution.json()
    [player] = client.get(BASE + '/leaderboard').json()['players']
    assert player['frags'] == len(effects)
    assert {hit['effect'] for hit in client.get(BASE + '/hits').json()['hits']} == set(effects)


def test_disabled_game_invalidates_pending_scores_and_release_is_scoped(surface):
    _, game, _, client = surface
    game.save_settings(GameSettings(enabled=True))
    assert game.claim_renderer(PRIMARY)
    assert client.request('DELETE', BASE + '/renderer', json={'renderer_id': OTHER}, headers=HEADERS).status_code == 204
    assert not game.claim_renderer(OTHER)
    assert client.request('DELETE', BASE + '/renderer', json={'renderer_id': PRIMARY}, headers=HEADERS).status_code == 204
    assert game.claim_renderer(OTHER)
    unplayed = sample(game, 'unplayed')
    game.save_settings(GameSettings(enabled=False, mode='level'))
    assert not game.claim_renderer(OTHER)
    game.save_settings(GameSettings(enabled=True, mode='level'))
    assert game.claim_renderer(OTHER)
    result = client.post(BASE + '/outcome', json=outcome('unplayed', unplayed, renderer=OTHER), headers=HEADERS)
    assert result.status_code == 404


def test_provider_fallback_stays_separate_and_concurrent_duplicate_counts_once(surface):
    _, game, _, client = surface
    game.save_settings(GameSettings(enabled=True))
    assert game.claim_renderer(PRIMARY)
    ticket = sample(game, 'first', user='Flügel', source='streamelements', account=None)
    report = ShotOutcome.model_validate(outcome('first', ticket))
    with ThreadPoolExecutor(4) as pool:
        assert sum(added for _, added in pool.map(game.resolve, [report] * 8)) == 1
    for shot, source in [('same-provider', 'streamelements'), ('another-provider', 'streamlabs')]:
        ticket = sample(game, shot, user='FLÜGEL', source=source, account=None)
        _, added = game.resolve(ShotOutcome.model_validate(outcome(shot, ticket)))
        assert added
    players = client.get(BASE + '/leaderboard?limit=2').json()['players']
    assert [(p['platform'], p['frags'], p['rank']) for p in players] == [('streamelements', 2, 1), ('streamlabs', 1, 2)]


def test_filtering_username_and_platform_selects_before_pagination(surface):
    _, game, _, client = surface
    game.save_settings(GameSettings(enabled=True))
    assert game.claim_renderer(PRIMARY)
    for shot, user, source, account in [
        ('old-name', 'EarlierName', 'twitch', 'twitch-flugel'),
        ('new-name', 'Flügel', 'twitch', 'twitch-flugel'),
        ('different-platform', 'FLÜGEL', 'streamlabs', 'streamlabs-flugel'),
        ('similar-name', 'FlügelFan', 'twitch', 'other-account'),
        ('leader-one', 'Leader', 'twitch', 'leader'),
        ('leader-two', 'Leader', 'twitch', 'leader'),
        ('leader-three', 'Leader', 'twitch', 'leader'),
    ]:
        ticket = sample(game, shot, user=user, source=source, account=account)
        assert game.resolve(ShotOutcome.model_validate(outcome(shot, ticket)))[1]

    all_players = client.get(BASE + '/leaderboard').json()['players']
    lead = client.get(BASE + '/leaderboard?limit=1').json()['players']
    assert lead == all_players[:1] and lead[0]['user'] == 'Leader'
    first = client.get(BASE + '/leaderboard', params={'user': ' FLÜGEL ', 'limit': 1}).json()
    second = client.get(BASE + '/leaderboard', params={'user': 'flügel', 'limit': 1, 'offset': 1}).json()
    assert first['total_players'] == second['total_players'] == 2
    assert first['players'] == [next(player for player in all_players if player['user'] == 'Flügel')]
    assert second['players'] == [next(player for player in all_players if player['user'] == 'FLÜGEL')]
    twitch = client.get(BASE + '/leaderboard', params={'user': 'flügel', 'platform': 'TWITCH'}).json()
    assert twitch['total_players'] == 1 and twitch['players'] == first['players']
    assert client.get(BASE + '/leaderboard', params={'user': 'Flüg'}).json()['total_players'] == 0
    assert client.get(BASE + '/leaderboard', params={'platform': 'streamlabs'}).json()['players'] == second['players']

    hits = client.get(BASE + '/hits', params={'user': 'FLÜGEL', 'platform': 'twitch'}).json()['hits']
    assert [(hit['interaction_id'], hit['user']) for hit in hits] == [('new-name', 'Flügel'), ('old-name', 'EarlierName')]
    offset_hits = client.get(BASE + '/hits', params={'user': 'flügel', 'platform': 'twitch', 'limit': 1, 'offset': 1}).json()
    assert offset_hits['hits'] == hits[1:]
    assert client.get(BASE + '/hits', params={'user': 'EarlierName'}).json()['hits'] == []
    assert client.get(BASE + '/hits', params={'user': 'flügel', 'platform': 'streamlabs'}).json()['hits'][0]['interaction_id'] == 'different-platform'

    schema = client.get(BASE + '/schema').json()['query']
    assert schema['limit']['maximum'] == 100 and schema['user']['match'] == 'exact' and schema['rank'] == 'global'


def test_scoring_routes_require_local_access_and_write_header(surface):
    app, game, changes, client = surface
    assert client.put(BASE + '/settings', json={'enabled': True, 'mode': 'frags'}).status_code == 403
    assert client.post(BASE + '/renderer', json={'renderer_id': PRIMARY}).status_code == 403
    assert client.get(BASE + '/hits?limit=101').status_code == 422
    assert client.get(BASE + '/players/forged').status_code == 422
    with TestClient(app, client=('192.168.1.10', 50001)) as remote:
        assert remote.get(BASE + '/leaderboard').status_code == 403
        assert remote.put(BASE + '/settings', json={'enabled': True, 'mode': 'frags'}, headers=HEADERS).status_code == 403
    assert not game.settings().enabled
    assert not changes


def test_elapsed_renderer_can_be_replaced_and_expired_shots_are_ignored(surface, monkeypatch):
    _, game, _, client = surface
    now = {'value': 1000.0}
    monkeypatch.setattr(facecast_game, 'time', SimpleNamespace(time=lambda: now['value'], monotonic=lambda: now['value']))
    game.save_settings(GameSettings(enabled=True))
    assert game.claim_renderer(PRIMARY)
    issued = sample(game, 'shot')
    now['value'] += facecast_game.RENDERER_SECONDS + 1
    assert game.claim_renderer(OTHER)
    assert client.post(BASE + '/outcome', headers=HEADERS, json=outcome('shot', issued)).status_code == 409
    now['value'] += facecast_game.ATTEMPT_SECONDS
    assert game.claim_renderer(OTHER)
    assert client.post(BASE + '/outcome', headers=HEADERS, json=outcome('shot', issued, renderer=OTHER)).status_code == 409
    assert client.get(BASE + '/leaderboard').json()['players'] == []

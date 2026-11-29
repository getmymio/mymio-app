from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.schemas import LiveAppearance


def test_motion_and_portrait_edits_travel_with_an_approved_donation(tmp_path):
    fields = {
        'head_motion': 'spring', 'head_frame': 'circle', 'head_flip': True, 'head_hue': -80,
        'head_zoom': 1.45, 'head_pan_x': -25, 'head_pan_y': 17, 'head_rotation': 9,
        'head_intensity': 1.6, 'head_sensitivity': .65, 'head_color':'#2255ff','head_hair':'#252322','head_skin':'#aa8260','enter_animation': 'iris',
        'exit_animation': 'fold', 'text_animation': 'spotlight', 'text_reveal_ms': 560,
    }
    with TestClient(create_app(tmp_path)) as api:
        api.put('/api/live/queue/settings', json={'paused': True, 'review_mode':'manual'}).raise_for_status()
        api.put('/api/live/appearance', json=fields).raise_for_status()
        tip = api.post('/api/donations', json={'user':'Ewa','amount':5,'currency':'PLN','text':'Cześć!'}).json()
        assert all(tip['appearance'][k] == value for k,value in fields.items())
        api.put('/api/live/appearance', json={'head_motion':'still'}).raise_for_status()
        api.post('/api/live/queue/'+tip['id']+'/approve').raise_for_status()
        with api.websocket_connect('/ws/events?delivery=2') as obs:
            assert obs.receive_json()['type'] == 'connected'
            api.post('/api/live/queue/resume').raise_for_status()
            while True:
                message = obs.receive_json()
                if message['type'] == 'live_delivery':
                    assert all(message['donation']['appearance'][k] == value for k,value in fields.items())
                    break
        defaults = api.get('/api/live/appearance').json()
        assert defaults['head_frame'] == 'open' and defaults['head_zoom'] == 1
        for invalid in ({'head_motion':'unknown'}, {'head_sensitivity':0}, {'head_zoom':2.1},
                        {'head_hue':200}, {'text_reveal_ms':1501}, {'text_animation':'external'}, {'head_skin':'red'}):
            assert api.put('/api/live/appearance', json=invalid).status_code == 422


def test_all_new_animation_ids_validate_in_saved_presets():
    for field, options in {
        'enter_animation': ['wipe','iris','drop','swing','unfold','glide-right'],
        'exit_animation': ['wipe','iris','drop','tilt','fold'],
        'text_animation': ['wipe','pop','tilt','glide','roll','stretch','spotlight'],
        'head_motion': ['classic','still','nod','sway','spring','pulse','drift','tilt'],
    }.items():
        for option in options:
            assert getattr(LiveAppearance.model_validate({field:option}),field) == option

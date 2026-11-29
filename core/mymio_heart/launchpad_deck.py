from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse

from .launchpad import Run, TileId
from .launchpad_network import desktop_request

router = APIRouter()
_PLUGIN_ID = 'local.mymio.launchpad'
_PACKAGE_NAME = f'{_PLUGIN_ID}.streamDeckPlugin'
_PACKAGE = Path(__file__).resolve().parents[2] / 'tools' / 'streamdeck' / _PACKAGE_NAME
_HEADERS = {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}


def _button(tile):
    button = {'id': tile['id'], 'label': tile['label'], 'sticky': bool(tile.get('sticky'))}
    if tile.get('behavior', 'press') != 'press':
        button['behavior'] = tile['behavior']
    return button


@router.get('/api/launchpad/deck/buttons')
async def deck_buttons(request: Request):
    service = desktop_request(request, changing=True).service
    return JSONResponse({'boards': [
        {'id': board['id'], 'name': board['name'], 'buttons': [_button(tile) for tile in board['tiles']]}
        for board in service._boards()
    ]}, headers=_HEADERS)


@router.get('/api/launchpad/deck/button/{tile_id}')
async def deck_button(request: Request, tile_id: TileId):
    service = desktop_request(request, changing=True).service
    for board in service._boards():
        for tile in board['tiles']:
            if tile['id'] == tile_id:
                button = _button(tile)
                if button.get('behavior') == 'toggle':
                    button['options'] = [tile['primary_option_label'], *(option['label'] for option in tile['toggle_options'])]
                    button['next_option'] = service.toggle_positions().get(tile_id, 0)
                return JSONResponse({'button': button}, headers=_HEADERS)
    raise HTTPException(404, 'This Launchpad button was removed. Choose another button on your Stream Deck.')


@router.post('/api/launchpad/deck/gesture')
async def deck_gesture(request: Request, payload: Run):
    transport = desktop_request(request, changing=True)
    result = await transport.service.command('run_tile', payload.model_dump(), owner='stream-deck')
    transport.notify()
    return result


@router.get('/api/launchpad/deck/plugin', include_in_schema=False)
async def deck_plugin(request: Request):
    desktop_request(request)
    if not _PACKAGE.is_file():
        raise HTTPException(404, 'The Stream Deck plugin package is missing from this Mymio installation.')
    return FileResponse(_PACKAGE, filename=_PACKAGE_NAME, media_type='application/octet-stream', headers=_HEADERS)

"""A scoped review page on the restricted guest listener, separate from Studio."""
from __future__ import annotations

import hashlib
import secrets
import time
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import FileResponse
from pydantic import Field, ValidationError, field_validator

from .donation_webhook_service import read_body
from .launchpad_network import desktop
from .observability import observe
from .storage import new_id
from .stream_intelligence import Strict, commit
from .studio_episode_exports import IDENTIFIER, completed_export


router = APIRouter(prefix='/api/studio/episodes/reviews',tags=['Studio episode review'])
KEY = 'studio_episode_reviews'
ASSETS = Path(__file__).parent / 'guest_assets'


class NewReview(Strict):
    export_id: str = Field(pattern=r'^[a-f0-9]{32}$')
    variant: Literal['video','vertical'] = 'video'
    title: str = Field(min_length=1,max_length=100)
    hours: int = Field(default=48,ge=1,le=168)


class ReviewNote(Strict):
    name: str = Field(min_length=1,max_length=48)
    text: str = Field(min_length=1,max_length=900)
    second: float = Field(ge=0,le=18000,allow_inf_nan=False)

    @field_validator('name','text')
    @classmethod
    def clean(cls,value):
        normalized = ' '.join(value.split())
        if not normalized or any(ord(character)<32 for character in normalized):
            raise ValueError('Type a name and a comment.')
        return normalized


class ResolveNote(Strict):
    resolved: bool


class ReviewAddress(Strict):
    url: str | None = Field(default=None,max_length=512)


def authorize_desktop(request,write=False):
    if not desktop(request) or write and request.headers.get('x-mymio-production-tools')!='1':
        raise HTTPException(403,'Open Studio on the Mymio computer.')
    return request.app.state.studio_episode_review


def digest(secret):
    return hashlib.sha256(secret.encode()).hexdigest()


def allow_site(request):
    if request.headers.get('sec-fetch-site') not in (None,'same-origin'):
        raise HTTPException(403,'Open the review in its own browser tab.')


class EpisodeReview:
    def __init__(self,state):
        self.state = state

    @property
    def store(self):
        return self.state.store

    def rows(self):
        return self.store.data.get(KEY,[])

    def active(self,row):
        return row.get('revoked') is not True and row.get('expires',0)>time.time()

    def has_active_links(self):
        return any(self.active(row) for row in self.rows())

    async def resume_receiver(self):
        if not self.has_active_links():
            return
        room=self.state.guest_room
        try:
            await room.ensure_capture_receiver()
            named=self.store.data.get('episode_capture_public_address')
            if named and not room.public_address:
                await room.set_address(named,allow_empty=True)
        except HTTPException as error:
            observe(self.store,category='studio',level='warning',event='episode_review_receiver_unavailable',message=str(error.detail))

    def row(self, identifier):
        item = next((entry for entry in self.rows() if entry['id']==identifier),None) if IDENTIFIER.fullmatch(identifier) else None
        if item is None:
            raise HTTPException(404,'This review link is unavailable.')
        return item

    def projection(self,row, *, host=False):
        item = {key:row[key] for key in ('id','title','created','expires','comments')}
        if host:
            item.update(active=self.active(row),export_id=row['export_id'],variant=row['variant'])
        return item

    def check(self,identifier,token):
        row = self.row(identifier)
        if not self.active(row) or not 36<=len(token)<=96 or not secrets.compare_digest(row['digest'],digest(token)):
            raise HTTPException(404,'This review link expired or was removed.')
        return row

    def host(self):
        room = self.state.guest_room
        settings = room.snapshot()
        return {key:settings.get(key) for key in ('local_address','public_address','tunnel','message')}

    async def create(self,value):
        title = ' '.join(value.title.split())
        if not title:
            raise HTTPException(422,'Give this review a title.')
        completed_export(self.store,value.export_id,value.variant)
        await self.state.guest_room.ensure_capture_receiver()
        token = secrets.token_urlsafe(32)
        now = time.time()
        row = {'id':new_id(),'export_id':value.export_id,'variant':value.variant,'title':title,
               'created':now,'expires':now+value.hours*3600,'digest':digest(token),'revoked':False,'comments':[]}
        with self.store.lock:
            old = self.rows()
            if sum(self.active(entry) for entry in old)>=24:
                raise HTTPException(409,'Close an active review before creating another.')
            keep = [entry for entry in old if self.active(entry)]
            inactive = [entry for entry in old if not self.active(entry)][-25:]
            commit(self.store,**{KEY:sorted([*keep,*inactive,row],key=lambda item:item['created'])})
        return {**self.projection(row,host=True),'fragment':token,**self.host()}

    def update(self,identifier,new):
        commit(self.store,**{KEY:[new if row['id']==identifier else row for row in self.rows()]})

    def note(self,identifier,token,value):
        with self.store.lock:
            row = self.check(identifier,token)
            _,_,duration = completed_export(self.store,row['export_id'],row['variant'])
            if value.second>duration+.1:
                raise HTTPException(422,'Move the playhead inside the video before adding a comment.')
            if len(row['comments'])>=160:
                raise HTTPException(409,'This review is full. Ask the producer for a new link.')
            note = {'id':new_id(),'name':value.name,'text':value.text,'second':round(min(value.second,duration),3),
                    'created':time.time(),'resolved':False}
            row = {**row,'comments':[*row['comments'],note]}
            self.update(identifier,row)
            return note


@router.get('')
async def review_list(request: Request):
    service = authorize_desktop(request)
    return {'reviews':[service.projection(row,host=True) for row in reversed(service.rows())],**service.host()}


@router.post('')
async def create_review(value: NewReview,request: Request):
    return await authorize_desktop(request,True).create(value)


@router.post('/connection')
async def remote_connection(value: ReviewAddress,request: Request):
    service = authorize_desktop(request,True)
    if not service.has_active_links():
        raise HTTPException(409,'Create a review link before starting a remote connection.')
    room = service.state.guest_room
    await room.ensure_capture_receiver()
    if value.url:
        await room.set_address(value.url,allow_empty=True)
        with service.store.lock:
            commit(service.store,episode_capture_public_address=room.public_address)
    else:
        await room.quick(allow_empty=True)
        with service.store.lock:
            commit(service.store,episode_capture_public_address=None)
    return service.host()


@router.delete('/{identifier}')
async def revoke_review(identifier: str,request: Request):
    service = authorize_desktop(request,True)
    with service.store.lock:
        row = service.row(identifier)
        updated = {**row,'revoked':True}
        service.update(identifier,updated)
        return service.projection(updated,host=True)


@router.put('/{identifier}/comments/{note_id}')
async def resolve_review_note(identifier: str,note_id: str,value: ResolveNote,request: Request):
    service = authorize_desktop(request,True)
    with service.store.lock:
        row = service.row(identifier)
        if not any(note['id']==note_id for note in row['comments']):
            raise HTTPException(404,'This comment is unavailable.')
        updated = {**row,'comments':[{**note,'resolved':value.resolved} if note['id']==note_id else note for note in row['comments']]}
        service.update(identifier,updated)
        return service.projection(updated,host=True)


def add_review_routes(app,state):
    def service():
        return state.studio_episode_review

    def cookie(identifier):
        return 'mymio-review-'+identifier

    @app.get('/episode-review/{identifier}/')
    async def page(identifier: str):
        service().row(identifier)
        return FileResponse(ASSETS/'episode-review.html')

    @app.get('/episode-review-asset/{name}')
    async def asset(name: Literal['episode-review.js','episode-review.css']):
        return FileResponse(ASSETS/name)

    @app.post('/episode-review-data/{identifier}/join')
    async def join(identifier: str,request: Request,response: Response):
        allow_site(request)
        token = request.headers.get('x-episode-review','')
        row = service().check(identifier,token)
        response.set_cookie(cookie(identifier),token,max_age=max(1,int(row['expires']-time.time())),
                            path='/episode-review-data/'+identifier,httponly=True,samesite='strict',
                            secure=request.url.hostname not in {'127.0.0.1','localhost','::1'})
        return service().projection(row)

    @app.get('/episode-review-data/{identifier}')
    async def status(identifier: str,request: Request):
        allow_site(request)
        row = service().check(identifier,request.cookies.get(cookie(identifier),''))
        return service().projection(row)

    @app.get('/episode-review-data/{identifier}/video')
    async def video(identifier: str,request: Request):
        allow_site(request)
        row = service().check(identifier,request.cookies.get(cookie(identifier),''))
        _,file,_ = completed_export(service().store,row['export_id'],row['variant'])
        return FileResponse(file,media_type='video/mp4')

    @app.post('/episode-review-data/{identifier}/comments')
    async def add_comment(identifier: str,request: Request):
        allow_site(request)
        token = request.cookies.get(cookie(identifier),'')
        service().check(identifier,token)
        try:
            value = ReviewNote.model_validate_json(await read_body(request,6000))
        except ValidationError:
            raise HTTPException(422,'Add a name, playback time and short comment.') from None
        return service().note(identifier,token,value)

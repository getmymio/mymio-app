"""Bound multipart bytes before the parser can retain a temporary upload."""
from fastapi import HTTPException, Request
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.formparsers import MultiPartException


async def bounded_multipart(request, handler, maximum, detail):
    declared = request.headers.get('content-length')
    if declared is not None:
        try:
            length = int(declared)
        except ValueError as error:
            raise HTTPException(400, 'The upload size header is invalid.') from error
        if length < 0:
            raise HTTPException(400, 'The upload size header is invalid.')
        if length > maximum:
            raise HTTPException(413, detail)
    received = 0
    exceeded = False
    async def bounded_receive():
        nonlocal received, exceeded
        message = await request.receive()
        if message['type'] == 'http.request':
            received += len(message.get('body', b''))
            if received > maximum:
                exceeded = True
                # The multipart parser closes already spooled files for this exception.
                raise MultiPartException(detail)
        return message
    try:
        return await handler(Request(request.scope, receive=bounded_receive))
    except StarletteHTTPException as error:
        if exceeded:
            raise HTTPException(413, detail) from error
        raise

#!/bin/sh
MYMIO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec /bin/sh "$MYMIO_ROOT/setup.sh"

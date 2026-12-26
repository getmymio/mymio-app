#!/bin/sh
set -eu
unset PYTHONHOME PYTHONPATH
MYMIO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "$(uname -s)" = "Darwin" ]; then
    MYMIO_BOOTSTRAP_LOG="$MYMIO_ROOT/.runtime/logs/bootstrap-shell.log"
    if ! mkdir -p "$MYMIO_ROOT/.runtime/logs"; then
        osascript -e 'display alert "Yap! by Mymio" message "Move Yap! to a folder you can write to, then open setup.command again." as critical'
        exit 1
    fi
    exec 2>>"$MYMIO_BOOTSTRAP_LOG"
    mymio_failure() {
        MYMIO_RESULT=$?
        if [ "$MYMIO_RESULT" -ne 0 ]; then
            osascript - "$MYMIO_BOOTSTRAP_LOG" <<'APPLESCRIPT'
on run argv
    display alert "Yap! by Mymio" message ("Setup could not finish. Check your connection and retry. Details are saved in " & item 1 of argv) as critical
end run
APPLESCRIPT
        fi
    }
    trap mymio_failure EXIT
    for MYMIO_PYTHON in "$MYMIO_ROOT/.runtime/python/bin/python3.11" /Library/Frameworks/Python.framework/Versions/3.11/bin/python3.11 python3.11 python3; do
        if "$MYMIO_PYTHON" -c 'import sys, tkinter; assert sys.version_info[:2] == (3,11)' >/dev/null 2>&1; then
            exec "$MYMIO_PYTHON" "$MYMIO_ROOT/bootstrap/setup_gui.py"
        fi
    done
    mkdir -p "$MYMIO_ROOT/.runtime"
    osascript -e 'display dialog "Yap! needs Python 3.11 with its graphical toolkit. Finish the official Python installer when it opens, then open setup.command again." buttons {"Continue"} default button "Continue" with title "Yap! by Mymio"'
    MYMIO_PKG="$MYMIO_ROOT/.runtime/python-3.11.9-macos11.pkg"
    curl --fail --location --proto '=https' --tlsv1.2 --output "$MYMIO_PKG" 'https://www.python.org/ftp/python/3.11.9/python-3.11.9-macos11.pkg'
    # macOS verifies the developer signature against its trusted certificate store.
    if ! pkgutil --check-signature "$MYMIO_PKG" > "$MYMIO_ROOT/.runtime/python-signature.txt"; then
        echo 'The Python package signature could not be verified. It has not been opened.' >&2
        exit 1
    fi
    if ! grep -q 'Python Software Foundation' "$MYMIO_ROOT/.runtime/python-signature.txt"; then
        echo 'The Python package publisher is not Python Software Foundation. It has not been opened.' >&2
        exit 1
    fi
    open "$MYMIO_PKG"
    exit 0
fi
for MYMIO_PYTHON in python3.11 python3; do
    if "$MYMIO_PYTHON" -c 'import sys, tkinter; assert sys.version_info[:2] == (3,11)' >/dev/null 2>&1; then
        exec "$MYMIO_PYTHON" "$MYMIO_ROOT/bootstrap/setup_gui.py"
    fi
done
echo 'Yap! needs Python 3.11 and Tk. Install them using your system package manager, then run setup.sh again.' >&2
exit 1

"""Build the standalone tray and keep the two independent release trees in sync."""
import argparse
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
FILES = ('Open Mymio.cmd', 'launcher/core.ps1', 'launcher/packages.ps1',
         'launcher/product.xaml', 'launcher/home.xaml', 'launcher/LICENSE')


def content(name):
    data = (ROOT / name).read_bytes().replace(b'\r\n', b'\n')
    if not data:
        raise ValueError(f'Empty launcher component {name}')
    return data.replace(b'\n', b'\r\n') if name.endswith('.cmd') else data


def sync(lyv, write):
    if not (lyv / 'Open Lyv!.ps1').is_file():
        raise ValueError('Provide the Lyv! repository root.')
    for name in FILES:
        target = lyv / name
        data = content(name)
        if write:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        if target.read_bytes().replace(b'\r\n', b'\n') != data.replace(b'\r\n', b'\n'):
            raise ValueError(f'Out of sync: {target}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--lyv', type=Path)
    parser.add_argument('--sync', action='store_true')
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    if args.sync and not args.lyv or not (args.lyv or args.output):
        parser.error('Supply --lyv for comparison or --output for packaging.')
    if args.lyv:
        sync(args.lyv, args.sync)
    if args.output:
        with ZipFile(args.output, 'w', compression=ZIP_DEFLATED) as bundle:
            for name in FILES:
                bundle.writestr('Mymio/' + name, content(name))
        with ZipFile(args.output) as check:
            if check.testzip():
                raise ValueError('Corrupt launcher archive')
        print('Verified', args.output)

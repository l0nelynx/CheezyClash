"""Validate the initial release or the complete set including both Mac builds."""
import argparse
import json
import os
from pathlib import Path

BASE = {
    'CheezyClash-APKs': ['*universal*.apk', '*arm64-v8a*.apk', '*armeabi-v7a*.apk', '*x86_64*.apk'],
    'CheezyClash-symbols': ['*.zip'],
    'CheezyClash-desktop-win': ['*.exe', '*.zip'],
    'CheezyClash-desktop-linux': ['*.AppImage', '*.deb'],
}
REQUIRED = {
    **BASE,
    'CheezyClash-desktop-mac-arm64': ['*.dmg', '*.zip'],
    'CheezyClash-desktop-mac-x64': ['*.dmg', '*.zip'],
}


def verify(root, required=REQUIRED):
    root = Path(root)
    for directory, patterns in required.items():
        for pattern in patterns:
            if not any(p.is_file() and p.stat().st_size > 0 for p in (root / directory).glob(pattern)):
                raise RuntimeError(f'Missing or empty release artifact: {directory}/{pattern}')
    names = set()
    for directory in required:
        for path in (root / directory).iterdir():
            if path.is_file():
                if path.name in names:
                    raise RuntimeError(f'Duplicate release asset name: {path.name}')
                names.add(path.name)


def plan_release(root):
    """Reuse complete Mac packages from an older tag run, if present."""
    verify(root, BASE)
    missing, files = [], []
    for arch in ('arm64', 'x64'):
        directory = Path(root) / f'CheezyClash-desktop-mac-{arch}'
        pair = [directory / f'CheezyClash-mac-{arch}.{ext}' for ext in ('dmg', 'zip')]
        if all(path.is_file() and path.stat().st_size for path in pair):
            files.extend(pair)
        else:
            missing.append(arch)
    return missing, files


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root')
    parser.add_argument('--base', action='store_true', help='Check Android, symbols, Windows and Linux only')
    args = parser.parse_args()
    if args.base:
        missing, files = plan_release(args.root)
        print(f'Mac builds to dispatch: {missing}')
        if 'GITHUB_OUTPUT' in os.environ:
            with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as out:
                print(f'macs={json.dumps(missing)}', file=out)
                print('mac_files<<EOF', file=out)
                for path in files:
                    print(path.as_posix(), file=out)
                print('EOF', file=out)
    else:
        verify(args.root)
    print('Required release files verified')

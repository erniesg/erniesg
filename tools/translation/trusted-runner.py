#!/usr/bin/env python3
"""Root administrator installation and verification of the reviewed VM runner.

Installation is separate from content publishing. Publishing calls only verify.
"""
import argparse
import base64
import hashlib
import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import tempfile

ROOT = pathlib.Path('/opt/erniesg-translation-publisher/v1')
SOURCE_FILES = {'package.json', 'package-lock.json'} | {
    f'tools/translation/{name}' for name in '''
    audit.mjs check-quality.mjs classify.mjs codex-cli.mjs content.mjs
    finalize.mjs frontmatter.mjs generate.mjs locked-regions.mjs mark-edited.mjs
    pages-sitemap.mjs pages.mjs prompts.mjs providers.mjs publish-merge-pages.mjs
    publish-output.mjs publish.mjs publisher-posix.py publisher-transaction.mjs
    reconcile-legacy.mjs repair.mjs research.mjs revise.mjs run-publish.mjs
    segments.mjs style-corpus.mjs sync.mjs trusted-runner.py
    '''.split()
}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def secure(path, directory=False):
    info = path.lstat()
    if info.st_uid != 0 or info.st_mode & 0o022 or path.resolve() != path:
        raise ValueError(f'Untrusted runner ownership or path: {path}')
    if not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)):
        raise ValueError(f'Unexpected runner entry type: {path}')


def inventory(root):
    return {str(path.relative_to(root)): digest(path)
            for path in sorted(root.rglob('*')) if path.is_file()}


def verify(root=ROOT, expected_hashes=None, expected_commit=None):
    for component in reversed([root, *root.parents]):
        secure(component, directory=True)
    secure(root / 'manifest.json')
    manifest = json.loads((root / 'manifest.json').read_text())
    if manifest.get('version') != 1 or not re.fullmatch(r'[0-9a-f]{40}', manifest.get('reviewedCommit', '')):
        raise ValueError('Invalid runner release identity')
    if expected_commit is not None and manifest['reviewedCommit'] != expected_commit:
        raise ValueError('Installed runner does not match the approved commit')
    expected = manifest['files']
    for entry in root.rglob('*'):
        secure(entry, directory=entry.is_dir())
    actual = inventory(root)
    actual.pop('manifest.json', None)
    if actual != expected:
        raise ValueError('Pinned runner content does not match its immutable manifest')
    source_manifest = json.loads((root / 'source-manifest.json').read_text())
    if source_manifest.get('reviewedCommit') != manifest['reviewedCommit']:
        raise ValueError('Runner source and installed release identities differ')
    source_files = source_manifest['files']
    if expected_hashes is not None and source_files != expected_hashes:
        raise ValueError('Installed runner differs from the reviewed publisher code')
    if any(actual.get(name) != value for name, value in source_files.items()):
        raise ValueError('Installed source files differ from their reviewed hashes')
    return manifest['reviewedCommit']


def copy_reviewed_source(source, staging, commit, expected_hashes):
    for parent in reversed([source, *source.parents]):
        secure(parent, directory=True)
    secure(source / 'source-manifest.json')
    expected_manifest = {'reviewedCommit': commit, 'files': expected_hashes}
    if json.loads((source / 'source-manifest.json').read_text()) != expected_manifest:
        raise ValueError('Bundle manifest differs from the independently reviewed inventory')
    for relative, expected_hash in expected_hashes.items():
        source_file = source / relative
        for parent in source_file.parents:
            if parent == source:
                break
            secure(parent, directory=True)
        secure(source_file)
        data = source_file.read_bytes()
        if hashlib.sha256(data).hexdigest() != expected_hash:
            raise ValueError('Reviewed source bundle changed before installation')
        target = staging / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    (staging / 'source-manifest.json').write_text(json.dumps(expected_manifest) + '\n')


def install(source, commit, expected_hashes):
    if os.geteuid() != 0:
        raise ValueError('Only a root administrator can install the reviewed runner')
    if set(expected_hashes) != SOURCE_FILES:
        raise ValueError('Independent inventory must name the complete reviewed runner')
    for component in reversed(ROOT.parent.parents):
        secure(component, directory=True)
    ROOT.parent.mkdir(exist_ok=True)
    secure(ROOT.parent, directory=True)
    if ROOT.exists() or ROOT.is_symlink():
        verify(expected_hashes=expected_hashes, expected_commit=commit)
        return
    staging = pathlib.Path(tempfile.mkdtemp(prefix='.install-', dir=ROOT.parent))
    try:
        copy_reviewed_source(source, staging, commit, expected_hashes)
        # Public, version-pinned dependencies. No package lifecycle code runs.
        subprocess.run([
            '/usr/bin/node', '/usr/lib/node_modules/npm/bin/npm-cli.js', 'ci',
            '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev',
        ], cwd=staging, check=True, env={
            'PATH': '/usr/bin:/bin', 'HOME': '/root', 'LANG': 'C.UTF-8',
        })
        # npm creates bin links; these tools are not used by this runtime.
        for entry in staging.rglob('*'):
            if entry.is_symlink():
                entry.unlink()
        for entry in [staging, *staging.rglob('*')]:
            os.chown(entry, 0, 0)
            os.chmod(entry, 0o755 if entry.is_dir() else 0o644)
        manifest = {'version': 1, 'reviewedCommit': commit, 'files': inventory(staging)}
        (staging / 'manifest.json').write_text(json.dumps(manifest, sort_keys=True) + '\n')
        os.chmod(staging / 'manifest.json', 0o644)
        verify(staging, expected_hashes, commit)
        os.rename(staging, ROOT)
    finally:
        if staging.exists():
            shutil.rmtree(staging)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['verify', 'install'])
    parser.add_argument('--source', type=pathlib.Path)
    parser.add_argument('--commit')
    parser.add_argument('--expected-hashes')
    args = parser.parse_args()
    expected_hashes = None
    if args.expected_hashes:
        expected_hashes = json.loads(base64.b64decode(args.expected_hashes, validate=True))
        if not isinstance(expected_hashes, dict) or not expected_hashes or any(
            not isinstance(name, str) or not isinstance(value, str)
            or not re.fullmatch(r'[0-9a-f]{64}', value)
            or any(not part or part in ('.', '..') for part in name.split('/'))
            or name in ('manifest.json', 'source-manifest.json')
            for name, value in expected_hashes.items()
        ):
            raise ValueError('Invalid reviewed runner source hashes')
    if args.commit and not re.fullmatch(r'[0-9a-f]{40}', args.commit):
        raise ValueError('Provide the immutable reviewed commit SHA')
    if args.command == 'install':
        if not args.source or not args.commit or not expected_hashes:
            raise ValueError('Install requires an approved source bundle, commit, and independent hashes')
        install(args.source.absolute(), args.commit, expected_hashes)
    if expected_hashes and (not args.commit or set(expected_hashes) != SOURCE_FILES):
        raise ValueError('Verification requires the approved commit and complete source inventory')
    print('Verified pinned translation runner:', verify(expected_hashes=expected_hashes, expected_commit=args.commit))


if __name__ == '__main__':
    main()

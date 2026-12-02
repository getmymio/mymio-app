# Contributing to Mymio

## Set up a development checkout

Use Python 3.11 and Node.js 22. On Windows, open PowerShell at the repository root and run these commands.

```powershell
py -3.11 -m venv .venv-test
.\.venv-test\Scripts\python.exe -m pip install -e "./core[test,integrations]"
npm.cmd ci
```

On macOS or Linux, use `python3.11 -m venv .venv-test`, `.venv-test/bin/python`, and `npm`.

## Verify a change

```powershell
.\.venv-test\Scripts\python.exe -m pytest core/tests/test_applications.py core/tests/test_avatar_interactions.py
npm.cmd run test:regression
npm.cmd run test:live
npm.cmd run test:studio
npm.cmd run test:release
```

The backend smoke tests use temporary data. Other suites may need the speech dependencies installed by Mymio setup. Run the tests for the areas you change.

The web regression command type-checks and builds the workspaces before running Playwright. Install its Chromium browser with `npx playwright install chromium` if a supported browser is unavailable.
The Live suite uses test data for setup, voice creation and testing, donation review, overlay publication, Launchpad, and Facecast. The Studio suite checks project editing, voiceover setup, and export recovery. The release checks verify the version, changelog, download links, and setup files.

Check shared changes through Mymio Live. Include both an empty workspace and an existing profile or project when the change affects saved data. See the [architecture overview](docs/architecture.md) for the source layout.

## Report a bug or submit a change

- Include reproduction steps, expected and actual behavior, and your operating system. Add the browser or OBS version when relevant.
- Keep changes focused. Describe what you tested and any limitations in the pull request.
- Use synthetic fixtures and redact logs before sharing. Keep local recordings, credentials, profiles, downloaded models, and generated reports out of commits.

# Contributing to Melopita

A small reproduction, a correction to the setup instructions or a test for
an editor you use can all help. Please follow the [code of conduct](CODE_OF_CONDUCT.md).

## Where to start

- [Search existing issues](https://github.com/MarselOtska/melopita-ai/issues) for
  the same behavior. If you find a match, add any new steps or environments
  that help reproduce it.
- [Report a bug or suggest a feature](https://github.com/MarselOtska/melopita-ai/issues/new/choose).
  For a larger change, describe the workflow first so others can discuss it.
- For a suspected vulnerability, follow the [security policy](SECURITY.md)
  before posting anything publicly.

Use a small example project you can share. Remove credentials, listener
keys, private paths, prompts and proprietary code from examples and images.

## Start a branch

Every change to `main` goes through a pull request, including changes by
maintainers. Start each change from the latest `main`. Use a short branch
name such as `fix/replay-focus`, `feat/agent-filter` or `docs/windows-setup`.

**Contributors without write access** can [fork Melopita](https://github.com/MarselOtska/melopita-ai/fork)
and clone the fork. Replace `YOUR-USERNAME` with your GitHub username.

```sh
git clone https://github.com/YOUR-USERNAME/melopita-ai.git
cd melopita-ai
git remote add upstream https://github.com/MarselOtska/melopita-ai.git
git fetch upstream
git switch --no-track -c fix/replay-focus upstream/main
```

**Maintainers** can work in their clone of `MarselOtska/melopita-ai` directly.

```sh
git fetch origin
git switch --no-track -c fix/replay-focus origin/main
```

## Make and test a change

See [Build from source](README.md#build-from-source) for prerequisites and
installation. You can run the tests without installing hooks in your account.
Use stable Rust and Node.js 22 to match the release checks.

For the CLI, hooks or listener, run from the repository root:

```sh
cargo test --locked
```

For the VS Code extension, run from the repository root:

```sh
cd vscode
npm ci
npm test
```

If a change crosses the [CLI and editor boundary](README.md#how-the-two-halves-talk),
run both suites and try the affected workflow in a trusted local test
workspace. Record the editor, operating system and CLI and extension versions.
An installed CLI and extension can be on different releases.

Keep the change focused. Include a regression test for a bug when possible
and update the relevant instructions if the workflow changes. Edit the Rust
or TypeScript sources directly and leave generated builds and packages out
of the pull request.

## Write the changelog entry

If users will notice the change, add a short English bullet under
[Unreleased](vscode/CHANGELOG.md#unreleased) in the same pull request.
Describe the result for someone using Melopita. For example, “Opening a replay
keeps focus in the code editor when the Melopita panel is open.” For internal
work such as CI or test maintenance, explain in the PR why no entry is needed.
Leave version numbers and release dates for the release PR.

## Open a pull request

1. Review the diff and stage the relevant files. Use a short English commit
   subject with a prefix such as `fix:`, `feat:`, `docs:`, `test:` or `ci:`.
   For example, `git commit -m "fix: keep replay focus in the code editor"`.
2. Push the branch with `git push -u origin HEAD`. Open a pull request from
   that branch to `MarselOtska/melopita-ai:main`. Use the same convention for the
   PR title. Fill in the template with the reason, changelog decision,
   test results and any gaps. Link the issue if there is one.
3. Check the **PR tests** results for Linux, Windows, macOS ARM64 and macOS
   Intel. Each runs both suites. Push fixes to the same branch. If `main`
   advances, merge the latest `upstream/main` (or `origin/main` for maintainers)
   into your branch after fetching and push again to rerun the checks.
4. A maintainer checks the diff and changelog, then merges once the branch
   is up to date and all four checks pass. Maintainers can merge their own
   PRs without a second approver. Prefer **Squash and merge** with the PR
   title so each change is easy to find in the release history.

Merging a PR does not publish a release. Maintainers prepare a separate
[release PR](README.md#marketplace-packages) and tag its merged commit.

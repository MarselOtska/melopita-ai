# Melopita security policy

## Report a vulnerability

Please keep vulnerability details out of public issues and pull requests.

1. Open [Security advisories](https://github.com/MarselOtska/melopita-ai/security/advisories).
   If **Report a vulnerability** is available, use it to send a private report.
2. If the button is missing, [open a public issue](https://github.com/MarselOtska/melopita-ai/issues/new)
   with the title **Private contact request** and ask a maintainer for a
   private channel. Leave out the affected component, impact, reproduction
   steps, logs and attachments. Wait for a private channel before continuing.

In the private report, include the CLI and extension versions, operating
system, editor and agent involved. Describe the access an attacker needs,
the steps to reproduce the problem in a disposable workspace and what the
attacker could read or change. Use dummy data. Never send real credentials,
listener keys, private prompts or proprietary source code.

## What to report

Melopita connects local agent hooks, the CLI, editor extensions and terminals.
The listener uses authenticated loopback connections. A report about a local
attack is useful when it explains which boundary an attacker can cross.

Examples include:

- A client without the listener key can send an authenticated command.
- A request for one workspace can read a selection or run a command in another.
- Opening an untrusted workspace starts a listener or triggers command execution.
- A crafted edit changes a file on disk during read-only replay.

For ordinary crashes and unexpected behavior without a security impact,
use the [bug report form](https://github.com/MarselOtska/melopita-ai/issues/new?template=bug_report.yml).

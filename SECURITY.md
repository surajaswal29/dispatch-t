# Security policy

Dispatch starts shells, runs Claude Code, installs Claude Code hooks and reads
session transcripts on your machine. A bug in any of these can be a security
bug, so please report it privately.

## Reporting a vulnerability

Use [private vulnerability reporting](https://github.com/surajaswal29/dispatch-t/security/advisories/new).
Do not open a public issue.

Please include:

- What an attacker can do, and what they need first (for example, a crafted
  repo, transcript or file name).
- Steps to reproduce, or a proof of concept.
- Your macOS, Dispatch and Claude Code versions.

You will get a reply within 7 days. Once a fix ships, the advisory is
published and you are credited, unless you ask not to be.

## Supported versions

Only the latest release gets security fixes.

## In scope

- Commands or scripts running without the user starting them.
- Rendered transcript, markdown or file content running script in the app.
- The bundled hook and status line scripts, and the shell startup files.
- Files read or written outside the folders a session works in.

Bugs in Claude Code itself go to [Anthropic](https://www.anthropic.com/responsible-disclosure-policy).

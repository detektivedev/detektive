# Security Policy

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues or discussions.

Instead, report them privately using GitHub Private Vulnerability Reporting:

- **[Report a security vulnerability](https://github.com/detektivedev/detektive/security/advisories/new)**

Please include as much of the following as possible to help us reproduce and resolve the issue quickly:

- Affected package(s) and version(s) (for example, `@detektive/cli@0.1.0`)
- Clear reproduction steps or a minimal proof of concept
- Expected vs. actual behavior and potential impact

We aim to acknowledge reports within **3 business days** and coordinate a fix and disclosure timeline with you.

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.1.x` | Yes       |

## Security Boundaries & Design

Detektive processes untrusted repository diffs, commit messages, PR descriptions, and source files with LLMs. Areas we treat as security-critical include:

- **Workspace tool confinement**: Read-only tools (`read_file`, `list_files`, `grep_search`, `git_show`) enforce `realpath` containment inside the reviewed checkout and block `.git/` internals and symlink escapes.
- **Git subprocess safety**: Git commands use argument arrays (`execFile` / `simple-git`) without shell interpolation and validate refs against option injection.
- **Untrusted content isolation**: Diffs, commits, and manifests are wrapped in explicit `<untrusted_*>` delimiters; project review guidelines (`DETEKTIVE.md`, `.detektive/rules.md`, etc.) are read from `baseSha` rather than `HEAD` so a pull request cannot weaken its own review rules.
- **API key handling**: Provider API keys are read from local environment variables or explicit runtime config and are never sent to Detektive servers.

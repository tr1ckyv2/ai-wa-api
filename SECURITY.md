# Security Policy

## Supported Versions

This project is under active development and has no versioned releases yet. Security fixes go to the latest commit on the `main` branch.

| Version | Supported |
| --- | --- |
| Latest `main` branch | :white_check_mark: |
| Older commits, forks and modified copies | :x: |

The bot requires Node.js 20 or newer. CI runs the tests on Node.js 20; the README recommends Node.js 24 LTS x64 on Windows.

## Reporting a Vulnerability

Do not report security vulnerabilities in public issues, discussions or pull requests.

Use GitHub private vulnerability reporting:

1. Open the repository Security tab: https://github.com/tr1ckyv2/ai-wa-api/security
2. Click **Report a vulnerability** (direct link: https://github.com/tr1ckyv2/ai-wa-api/security/advisories/new).
3. Describe the affected file or commit, the impact, and the steps to reproduce the problem. Add a suggested fix if you have one.
4. Remove secrets and private data from logs and screenshots: `adminToken`, `ftpPassword`, phone numbers, chat messages, `config.json` and the contents of `auth/`.

### What to expect

- This is a personal project maintained on a best-effort basis. I aim to acknowledge reports within 7 days.
- I will confirm receipt, investigate, and tell you whether the report is accepted or declined. If it is declined, I will explain why.
- If the report is accepted, I will fix it on `main` and coordinate the disclosure date with you. I will credit you in the advisory if you want.
- Keep the report private until the fix is available.

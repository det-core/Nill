# BugBot – Automated Issue Tracking for Software Teams

BugBot listens to application errors and creates structured GitHub issues automatically, reducing manual triage time and ensuring no critical bug goes unnoticed.

## Key Features

- **Automated Issue Creation** – Converts errors, exceptions, and log events into GitHub issues
- **Smart Labeling** – Applies labels (`bug`, `priority`, `severity`) based on error context
- **Team Notifications** – Mentions configured maintainers or teams
- **Rich Context** – Includes stack traces, environment details, and reproduction steps

## Quick Start

```bash
npm install -g bugbot
export GITHUB_TOKEN=ghp_your_token
bugbot init
bugbot start

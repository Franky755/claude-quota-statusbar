# Changelog

## [1.2.2] - Unreleased

### Added
- Sponsor link in the click menu, on the Marketplace page and in the GitHub repository.

## [1.2.1] - 2026-12-31

### Fixed
- Windows: the cost dashboard now opens on the current project when VS Code and Claude Code write the drive letter in different case.
- The dashboard's refresh button now shows an error when the sessions cannot be read, and keeps the previous numbers.

## [1.2.0] - 2026-12-30

### Added
- Cost dashboard with per-session detail (tokens, requests, cost and a per-model split, including subagents). Project totals are the sum of their sessions. Filter by project and by 7 days, 30 days or all time; export to CSV.
- Per-session cost ledger (`~/.claude/usage-statusbar-ledger.json`), synced daily, so totals survive Claude Code's transcript cleanup.
- Optional quota feed from Claude Code's own status line (macOS and Linux), with fewer API calls and no token needed. An existing status line keeps working.
- Weekly pace in the tooltip and as `{weeklyPace}`, forecasts for model-scoped quotas, and today's usage by project.
- Notifications when an alerted quota resets (`notifyOnReset`) and before a quota is forecast to run out (`forecastAlertMinutes`).
- Auto-resume limits: `autoResumeWeeklyCap`, `autoResumeMaxAgeMinutes` and `autoResumeMaxPerDay`.

### Changed
- Auto-resume leaves sessions to Claude Code 2.1.234+ when it continues them by itself. A session you picked is taken over only if it is still stopped 10 minutes later.
- Prices moved to `pricing.json`.

### Fixed
- Auto-resume woke sessions whose limit had reset days ago, ignored an exhausted weekly quota, and ran without knowing the quota.
- Auto-resume gave up for good when the terminal was not found on the first try.
- Outdated prices for Opus 5.6, Fable 5.2, Mythos 5.1/5.2 and Sonnet 5.5/5.6, and missing long-prompt rates for Haiku 5.5.
- Output tokens were undercounted when a message was logged in several steps.
- Only one alert was shown when several quotas crossed a threshold together, and small shifts in the reported reset time could repeat alerts.
- macOS: an expired credentials file hid a valid Keychain token, and Keychain lookups blocked the extension host.
- Manual refresh no longer bypasses an `HTTP 429` backoff, and the fetch lock between windows is now atomic.

### Security
- Auto-resume settings can no longer be set by a workspace, so a cloned repository cannot choose what is typed into a Claude session.

## [1.1.0] - 2026-11-25

### Added
- Auto-resume for open Claude Code sessions that stopped on a usage limit: terminal (CLI) sessions are resumed automatically, Claude Code panel sessions open with the message pre-filled. It is set up in advance from the menu: all open sessions (including later ones), only picked sessions, or off. The tooltip always shows whether it is armed. Resumed sessions get `continue` by default; an optional per-session message (✎ in the picker) can queue the next step.
- Threshold notifications, once per reset window, when a quota crosses the warning or error threshold.
- Burn-rate forecast in the tooltip (when you will hit 100%, or where you will land at reset).
- Today's local token usage per model with an estimated API-equivalent cost, including 1-hour cache writes.
- Quick menu on click (refresh, Claude usage page, auto-resume, copy summary, settings, log) and `claudeQuota.clickAction` to keep one-click refresh.
- Custom status bar template (`claudeQuota.statusBarFormat`) and `claudeQuota.hideWhenSignedOut`.
- 8 more languages: 简体中文, 日本語, 한국어, Español, Português (Brasil), Français, Deutsch, Русский. Reset times now follow the locale's time format.
- **Claude Quota** output channel for diagnostics (HTTP status codes and backoff, never tokens).
- README feature images generated from the extension's own formatting code (`npm run screenshots`).

### Changed
- Runtime strings moved to `i18n/<lang>.json`; the fallback language is now English instead of Vietnamese.
- Local `.jsonl` logs are read asynchronously and incrementally (only bytes appended since the last scan).

### Fixed
- Clicking the status bar during a background refresh was silently ignored; the refresh is now queued and shows a spinner.
- After a reset, a stale `resets_at` from the API could trigger a fast retry every tick; the fast retry now happens at most once per reset.
- Removed the unnecessary `Content-Type` header from the usage `GET` request.

## [1.0.0] - 2026-11-24

### Added
- Real-time 5-hour session, 7-day weekly, and model-scoped (e.g. Fable) quota percentages and reset countdowns on the status bar.
- Rich hover tooltip with visual progress bars, exact reset timestamps, and local `.jsonl` token usage stats.
- Cross-platform Claude Code OAuth lookup supporting Windows/Linux (`~/.claude/.credentials.json`, `CLAUDE_CONFIG_DIR`) and macOS Keychain (`Claude Code-credentials`).
- Cross-window atomic quota cache with fetch lock and `HTTP 429` `Retry-After` backoff.
- Bilingual support (`Tiếng Việt` and `English`) and customizable thresholds/alignment in VS Code Settings.

# ALLParse

[简体中文](README.md) | **English**

Watermark-free media parsing API and visual admin console supporting 9 major platforms. Returns direct links by default (zero server media bandwidth) over pure HTTP with no browser dependencies (typically 100–800ms per parse, sub-millisecond on cache hit).

> [!NOTE]
> This project only resolves links and does not store or re-host any media. Only parse content you have the right to access; you are responsible for how you use it.

## Live Demo

- Admin Console: https://hey-yx.com/allparse/
- API Base URL: https://hey-yx.com/allparse/api
- Demo Account: `admin` / `allparse-admin` (read-only preview mode; test share links directly in **Test Bench**)

<p><img src="assets/ui-workbench.png" alt="Parse Workbench" width="32.5%" /><img src="assets/ui-metrics.png" alt="Metrics" width="32.5%" /><img src="assets/ui-status.png" alt="Service Status" width="32.5%" /></p>

## Platforms

| Platform | Content | Notes |
|---|---|---|
| Douyin | Video, photo albums, live photos | Pure HTTP (signature-free API + HTTP signed) |
| Xiaohongshu (RedNote) | Note videos, original album images | Pure HTTP with dynamic proxy retries |
| Kuaishou | Video, photo albums | Pure HTTP (short-link expansion + share-page data) |
| Bilibili | Multi-part videos, DASH audio/video | Pure HTTP, relayed via `/media` |
| Weibo | Video, photo albums | Pure HTTP (anonymous API + URL conversion) |
| X / Twitter | Video, GIF, photo albums | Pure HTTP (public syndication endpoint) |
| YouTube | Video, Shorts | Pure API (innertube), relayed via `/media` |
| Instagram | Reels, Post, IGTV, photo albums | Anonymous GraphQL + pure HTTP `embed` |
| TikTok | Watermark-free video, albums, music | Pure HTTP public API |

## Quick Start

Paste this prompt to an AI coding agent to run locally or deploy with Docker:

```text
Read package.json, docker-compose.yml, and .env.example in this repo, then configure, start, and verify ALLParse (run locally with Bun or deploy via Docker Compose).
```

## Configuration

See [`.env.example`](.env.example) for all options:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `7777` | HTTP listen port |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / `allparse-admin` | Admin console credentials |
| `PREVIEW_MODE` | `false` | Preview mode (`true` enforces read-only; unlock with `ADMIN_UNLOCK_PASSWORD`) |
| `REQUIRE_API_KEY` | on in runtime | Enforce API Key on `/parse` (`false` to disable) |
| `PROXY_SECRET` | auto-generated | Signing secret for `/media` (`MEDIA_PROXY=off` disables relay) |
| `PROXY_<PLATFORM>` / `HTTPS_PROXY` | unset | Outbound proxy for overseas platforms (comma-separated pool supported) |

## Docs

- [`docs/调用案例.md`](docs/调用案例.md): API endpoints, HMAC signing, and error handling (Chinese)
- [`docs/详解-原理与使用.md`](docs/详解-原理与使用.md): Risk control, circuit breaking, and troubleshooting (Chinese)
- [`docs/开发者指南.md`](docs/开发者指南.md): Architecture and platform plugin guide (Chinese)

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=hey-yx/ALLParse&type=Date)](https://www.star-history.com/#hey-yx/ALLParse&Date)

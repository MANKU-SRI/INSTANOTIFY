# InstaNotify

InstaNotify is an Android app for tracking new video/Reel uploads from Instagram accounts you are authorized to monitor. It uses the official Meta/Instagram Graph API through an app-owned backend token broker; it does not scrape Instagram, store passwords, or monitor arbitrary public accounts.

## Features

- Jetpack Compose + Material 3 UI with light/dark themes.
- Dashboard with monitored-account count, detected video count, last check time, and quick actions.
- Add accounts by username or profile URL, with validation and official-API support checks.
- Accounts list with enable/disable, open profile, check now, and delete actions.
- Videos list with thumbnails, captions, timestamps, demo badges, and profile links.
- Notification history with read/unread state and notification actions.
- Settings for monitoring frequency, Wi-Fi-only checks, sound/vibration, theme, demo mode, connection status, and onboarding reset.
- WorkManager periodic/one-time checks, boot rescheduling, and Android notifications.
- Room database, DataStore preferences, EncryptedSharedPreferences session storage, Hilt DI, Retrofit/OkHttp/Gson.

## Architecture

```text
app/src/main/java/com/instanotify/app/
├── data/local      Room entities, DAOs, database
├── data/preferences DataStore settings and encrypted broker session
├── data/remote     Retrofit API, OAuth repository, live/demo data sources
├── domain          Pure parsing, dedupe, and use-case rules
├── notification    Notification helper and action receiver
├── worker          WorkManager worker and scheduler
├── ui/components   Shared Compose components
├── ui/navigation   Routes and bottom navigation
├── ui/screens      Dashboard, accounts, videos, history, settings, onboarding
└── ui/theme        Material 3 theme
```

The APK never contains the Meta app secret. It talks only to the backend endpoints in `backend/server.mjs`, which hold the app secret and call the Graph API.

## Build

Requirements:

- JDK 17+
- Android SDK 35 with build-tools 35.x
- Gradle 8.9 wrapper included

From the project root:

```powershell
.\gradlew.bat assembleDebug
```

Debug APK:

```text
app\build\outputs\apk\debug\app-debug.apk
```

Run unit tests:

```powershell
.\gradlew.bat testDebugUnitTest
```

## Configure live monitoring

1. Create a Meta app, add the Instagram product, and use **API setup with Instagram login**. Copy the **Instagram App ID** and **Instagram App Secret** from **Instagram > API setup with Instagram login > 3. Set up Instagram business login > Business login settings**.
2. Use an authorized professional/creator/business Instagram account.
3. Register an HTTPS redirect URI, for example `https://your-backend.example/v1/oauth/callback`. The reference backend serves this route and redirects to `instanotify://oauth/callback` after Meta authorization. Meta does not accept custom schemes as registered redirect URIs.
4. Supply the Android values without committing them. Either set environment variables before building:

```powershell
$env:BACKEND_BASE_URL = "https://your-backend.example/v1/"
$env:META_APP_ID = "your_instagram_app_id"
$env:OAUTH_REDIRECT_URI = "https://your-backend.example/v1/oauth/callback"
```

or add these lines to `local.properties` (already gitignored):

```properties
backend.base.url=https://your-backend.example/v1/
meta.app.id=your_instagram_app_id
oauth.redirect.uri=https://your-backend.example/v1/oauth/callback
```

`app/build.gradle.kts` reads environment variables first, then `local.properties`, then the demo placeholders.

5. Configure the backend with environment variables:

```powershell
$env:META_APP_ID = "your_instagram_app_id"
$env:META_APP_SECRET = "your_instagram_app_secret"
$env:OAUTH_REDIRECT_URI = "https://your-backend.example/v1/oauth/callback"
$env:PORT = "8787"
cd backend
node server.mjs
```

Or copy `backend/.env.example` to `backend/.env` and fill it in; the reference server loads that file automatically (environment variables take precedence). It uses only Node built-ins and requires Node 18+.

6. Deploy/start the backend, rebuild and install the app, open Settings, and choose **Connect Instagram**. A successful connection stores a broker session on the device and switches Demo mode off automatically.

## Backend endpoints

Base path: `/v1`

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness check |
| `GET` | `/oauth/callback` | Meta HTTPS callback; redirects to the app deep link |
| `POST` | `/oauth/exchange` | Exchange authorization code for broker session |
| `POST` | `/oauth/refresh` | Refresh long-lived Instagram token and issue new broker session |
| `GET` | `/media` | Fetch recent media through Instagram Graph API |
| `POST` | `/accounts/verify` | Confirm connected account matches requested username |

Requests to `/media` and `/accounts/verify` require `Authorization: Bearer <broker_access_token>`.

The included broker stores sessions in memory for reference only. Replace it with authenticated user storage, rate limiting, audit logging, TLS, and secret management before production use. Never put an Instagram user access token in the APK; the app only receives the broker token returned by `/oauth/exchange`.

## Demo mode

Demo mode is enabled by default because no real Meta credentials are bundled. All demo accounts, media, and notifications are generated locally and visibly marked as demo content. Demo mode never calls Instagram and cannot verify real accounts; connecting an Instagram account switches it off automatically.

## Limitations

- Official Instagram APIs do not support monitoring arbitrary private or public accounts without proper authorization.
- Instagram Basic Display is deprecated; live monitoring targets professional/creator/business accounts through the Graph API.
- Meta API permissions, review status, and Graph API version determine which fields and accounts are available.
- Notifications are best-effort on Android 13+ unless POST_NOTIFICATIONS is granted.
- Live behavior requires a reachable backend, approved Meta app configuration, and a connected authorized account.

## Tests

Unit tests cover username/URL parsing, timestamp parsing, new-upload selection, known-ID filtering, detection limits, and baseline behavior:

```text
app/src/test/java/com/instanotify/app/domain/ModelsTest.kt
```

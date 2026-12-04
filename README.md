# 👻 Spooky Assistant

![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-6d28d9?style=flat-square)
![Electron](https://img.shields.io/badge/built%20with-Electron-47848f?style=flat-square)
![License](https://img.shields.io/badge/license-Personal%20Use%20Only-e11d48?style=flat-square)

A tiny floating ghost that lives on your Windows desktop. It stays out of your way when you're working, tracks your deadlines, records classes and meetings, reacts to whatever you're playing on Spotify, and naps on the nearest edge of your screen when idle.

---

## What It Actually Does

### 👻 Desktop Companion
- **Lives on your screen edge** — after 10 seconds of idle time, Spooky glides to the closest edge of your monitor (works on multi-monitor setups), closes its eyes, and naps with floating `z z Z` animations. Hover near it to wake it up.
- **Reacts to what's happening** — tracks your mouse cursor across the entire screen, spins in celebration when you finish a task, and gets dizzy spiral eyes with flying bats whenever a deadline is overdue.
- **25+ time-aware greetings** — says something different depending on whether it's morning, afternoon, night, or past midnight.

### 📅 Deadlines & Google Calendar Sync
- **4-tier priority reminders** — reminders scale automatically with how important a task is:
  - **Santai (`low`):** H-1, H-3h
  - **Sedang (`medium`):** H-1, H-3h, H-1h
  - **Tinggi (`high`):** H-3, H-1, H-3h, H-1h
  - **Besar (`critical`):** H-7, H-3, H-1, H-3h, H-1h
- **No missed or overlapping alerts** — batches simultaneous deadlines into one message, catches overdue tasks from the last 24 hours on startup, and reads out a daily H-0/H-1 briefing.
- **Google Calendar `.ics` sync** — pulls upcoming events and full descriptions from your private Google Calendar iCal feed (ignoring `VALARM` noise), plus 1-click export of local tasks back to Google Calendar.
- **Natural-language input** — type something like `"Submit lab report Nov 30 at 2 PM"` and let AI fill in the date, time, and priority.

### 🎙️ Meeting Notetaker & Online Class Mode
- **Two dedicated modes** inside the **Session** tab:
  - **Meeting Mode (MoM)** — records mic only or mixed system audio + mic (Zoom, Google Meet, Discord) and produces concrete, verbatim-backed notes with individual revision/action checklists (1-click add to tasks). Auto-saves `.md` files to `notulensi/`.
  - **Online Class Mode** — captures up to 15 screen snapshots of slides or code, includes an instant **"Explain Now"** button that reads what's currently on screen, generates study notes with click-to-reveal review quizzes, and auto-saves to `catatan_kelas/`.
- **Built for long sessions** — automatically rotates and summarizes audio in 30-minute chunks so 2–3 hour classes don't hit API payload limits.

### 🎧 Spotify Vibe Watcher
- Reads the currently playing track directly from the **Spotify Desktop** app on Windows (no login or OAuth needed).
- Drops a short, spontaneous bubble comment about the song's mood/vibe on your first track, then stays quiet for a random 5–14 songs (with a 15-minute minimum cooldown and anti-skip filter) so it never gets annoying. Stays silent (no TTS) so it won't talk over your music.

### 💬 Multi-Provider AI & Hands-Free Voice
- Switch chat providers anytime between **Gemini**, **Groq** (Llama 3.3 70B), and **OpenRouter**.
- Local Windows wake-word listener (`"Hey Spooky"` via `System.Speech`, zero API calls while idle) with synced neural TTS replies.
- Open Windows apps, launch URLs/searches, start or stop recordings, and add tasks by voice or chat.

---

## Controls & Shortcuts

| Action | What Happens |
| :--- | :--- |
| **Left-click ghost** | Expand or collapse the dashboard drawer |
| **Drag ghost** | Move anywhere across your monitor(s) |
| **Right-click ghost** | Quick menu (Open Dashboard, Peek, Hide to Tray, Reset Position, Quit) |
| **`Ctrl + Shift + H`** | Instantly hide or show Spooky from any app |
| **`Ctrl + Shift + S`** | Trigger voice command manually from anywhere |

---

## Quick Start

### Requirements
- **Windows 10/11** (used for local `System.Speech` wake-word, system audio capture, and Spotify detection)
- **Node.js 18+**
- A [Google AI Studio](https://aistudio.google.com/) API key (needed for audio transcription, slide vision, and neural TTS)

### Run Locally
```bash
git clone https://github.com/nzrlfrrs/spooky_assistant.git
cd spooky_assistant
npm install
npm start
```

### Setup
Copy `config.example.json` to `config.json` or configure everything inside the **Settings** tab:
- **Gemini API Key** — required for audio notes, screen explanations, and neural TTS.
- **Groq / OpenRouter API Key** *(optional)* — faster or alternative chat providers.
- **Google Calendar iCal URL** *(optional)* — grab it from Google Calendar under *Settings → Integrate calendar → Secret address in iCal format*.

All personal data (`config.json`, `tasks.json`, `notulensi/`, `catatan_kelas/`) is gitignored and stays locally on your machine.

---

## Project Layout

```text
src/
├── main/
│   ├── main.js              # Electron window, multi-monitor edge snap, tray, IPC & hotkeys
│   ├── aiEngine.js          # Multi-provider chat, MoM, class notes, vision & neural TTS
│   ├── taskManager.js       # Local task store & 4-tier deadline reminder engine
│   ├── calendarSync.js      # Zero-dependency iCal (.ics) parser & Google Calendar links
│   ├── jarvisController.js  # Local Windows wake-word listener & app launcher
│   ├── spotifyWatcher.js    # Local Spotify Desktop watcher & organic comment scheduler
│   └── configManager.js     # Local config persistence
├── preload/
│   └── preload.js           # Context-isolated IPC bridge
└── renderer/
    ├── index.html
    ├── style.css
    └── app.js
```

## License

**Personal Use Only** (Non-Commercial, No-Derivatives) — Copyright © 2026 **nzrlfrrs**.  
You are welcome to clone and run Spooky Assistant for personal use, but commercial use, modification for redistribution, or re-uploading without written permission is strictly prohibited. See [LICENSE](./LICENSE) for full terms.

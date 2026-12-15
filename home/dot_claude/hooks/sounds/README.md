# Claude Code Sound Files

Notification WAV files for Claude Code hooks, named `Claude${EventType}.wav` (PascalCase). Missing event files fall back to `ClaudeNotification.wav`.

## Sound Files

| EventType           | File Name                     | Description                     |
| ------------------- | ----------------------------- | ------------------------------- |
| `Notification`      | `ClaudeNotification.wav`      | Default notification (fallback) |
| `Stop`              | `ClaudeStop.wav`              | Task completion                 |
| `Error`             | `ClaudeError.wav`             | Error notification              |
| `PermissionRequest` | `ClaudePermissionRequest.wav` | Permission request              |
| `AskUserQuestion`   | `ClaudeAskUserQuestion.wav`   | User input required             |

`Notification` maps `notification_type` as follows: `permission_prompt` uses `PermissionRequest`. `idle_prompt` and `elicitation_dialog` use `AskUserQuestion`; others use `Notification`.

`Prefix.wav` (optional) plays before the event sound in fallback mode to distinguish machines. macOS TTS: `say -o Prefix.aiff "MacBook Pro" && ffmpeg -i Prefix.aiff Prefix.wav`. Linux TTS: `espeak -w Prefix.wav "Dev Server"`.

## Platform Support

Playback is handled by `lib/unified-audio-engine.ts`:

- **macOS**: `afplay`
- **Linux**: `paplay` (`pulseaudio-utils`), falling back to `aplay -q` when `paplay` is unavailable
- **WSL**: PowerShell `System.Media.SoundPlayer`

## Gain Adjustment

`adjust-gain.sh` adjusts WAV volume with `sox` (e.g. `./adjust-gain.sh -6dB *.wav`). It creates a one-time `.bak.wav` backup per file without overwriting existing backups. Run `./adjust-gain.sh --backup-restore` to restore backups.

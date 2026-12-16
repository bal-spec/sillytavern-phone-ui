# Changelog

## 1.9.0
- **An earlier photo can be sent again.** A photo's prompt leaves the message once it is made, so later replies never knew which photos existed, and "she sends him the earlier picture" generated a new photo that rarely matched. Before each reply the model is now shown the chat's latest photos, numbered, with who sent each and what it shows, and `[IMG]#3[/IMG]` shows photo 3 again with nothing generated. A number with no photo behind it gives a warning instead of a picture. Numbers follow the order of photos in the chat; deleted photos keep theirs.

## 1.8.1
- **A photo stays with the reply it was taken in.** Photos are kept on the message, and SillyTavern starts a new swipe with what the previous one had, so a photo came back on every later swipe, even a reply with no phone in it. There it had no place, and it was added after the message. A new swipe now starts with no photos; the earlier swipe keeps its own.
- **Editing a message no longer makes its photo disappear.** An edit redraws the message from its text, which removed the photo and voice-note players until the chat was reloaded. They are put back after the edit, and after swiping back to an earlier reply.

## 1.8.0
- **A photo that names no one looks like whoever sent it.** The look from Image Generation's character prompts was added only for the people a photo's prompt names. Some models write "a woman with long dark hair" and no name, so nothing was added and the generator drew a stranger. When the prompt names no one in the chat, the sender's look is added.
- **A photo can be deleted.** 🗑 in the photo's caption bar deletes the whole photo, or, when it has several versions, just the one on screen. A deleted photo is not generated again on reload. The image files stay in `user/images`.
- The version logged on load had been left at 1.6.1; it now matches the manifest.

## 1.7.1
- Saving a photo to the gallery files it under the character who sent it (or the chat's one character, for a Narrator message), using SillyTavern's own gallery folder for that card. In a group chat it had gone to whoever happened to be current, or to no character at all.

## 1.7.0

### Bug Fixes

- **The photo lands in the box the model drew for it.** When a model builds its own phone card it often draws a styled rectangle reading `[ photo ]` inside the thread and writes the `[IMG]` tag out in the narration. The anchor placed at the tag's position is a direct child of the message, so the real photo rendered beside the card while the black box inside it stayed empty for good. A leaf element whose whole text is a placeholder word is now a candidate placeholder too, and being nested inside the card it wins the deepest-wins rule.
- **A photo remembers how it was folded.** The fold was stored per photo when you clicked the bar, but a photo that had never been clicked inherited whatever the global default happened to be at render time, so changing the default refolded old photos. A photo now records the fold it was born with, and both retry paths rebuild with the fold it already had instead of the default.

## 1.6.1

### Bug Fixes

- **A photo goes to the placeholder inside the phone bubble, not one loose in the prose.** The model usually writes its own `<div data-phone-img>` inside the thread *and* an `[IMG]` tag in the narration. Since 1.5.1 that tag became a second anchor earlier in the message, and the photo rendered there — in the prose, outside the thread, which is exactly the fault the anchor was added to fix. An anchor is now only written when the message has no placeholder of its own, and where several share an index the deepest one wins.

## 1.6.0

### New Features

- **Photos look like the people in them, in group chats too.** SillyTavern applies a character's image-prompt prefix only in a 1:1 chat — `getCharacterPrefix()` returns nothing the moment a group is selected — so every photo in a group scene was generated with no description of its subject, and the generator invented strangers. The extension now prepends the prefix itself for whoever the prompt names, taken from the per-character prompt in Image Generation settings, or the card's own `sd_character_prompt` field. With neither set, nothing changes.

## 1.5.3

### Bug Fixes

- **The caption bar belongs to the photo, not the thread.** A phone thread is a flex column, so the image wrapper stretched to the full screen width and the 1.5.0 caption bar ran edge to edge above the photo — reading as a strip sitting outside the conversation rather than part of the message. The wrapper now shrinks to the photo and aligns to the start, and the bar cannot exceed the photo's width.

## 1.5.2

- **The running version is logged on load.** SillyTavern imports an extension from a fixed URL with no cache-buster, so a browser can keep running an old copy after an update. The console now prints `[phone-ui] v1.5.2 loaded`; if that does not match `manifest.json`, the page is stale.

## 1.5.1

### Bug Fixes

- **Photos stay inside the phone block after a reload.** Processing a message deleted its `[IMG]` tags outright, so nothing remained in the message text to restore against. The first render put the photo in the right place using a DOM marker, but on the next page load `restoreImage` found no placeholder and appended the photo — and, since 1.5.0, its caption bar — to the end of the message, outside the phone thread it belonged to. Each tag is now replaced by a `data-phone-img` anchor at its own position, and a photo that has lost its anchor is appended to the phone block rather than to the whole message.

## 1.5.0

### New Features

- **Collapsible photos**: every photo carries a caption bar (a caret, "Photo", and the start of its prompt). Click the bar to fold the photo down to that one line, click again to unfold. The state is saved with the message, so a reload shows each photo the way it was left.
- **`/phone-photos collapsed | expanded`**: folds or unfolds every photo in the current chat and makes that the default for new photos. Without an argument it reports the current default.

## 1.3.0

### New Features

- **Save to gallery button**: Per-image download button (top-right corner, appears on hover) saves the current image to the character gallery. Tracks saved state per carousel variant — saved images show a permanent dimmed checkmark and cannot be saved again. State persists across reloads.
- **Skip gallery by default**: Images generated by the extension use `gallery=false` to avoid cluttering the character gallery. Backwards-compatible with SillyTavern release (parameter is silently ignored on older versions).

### Bug Fixes

- **Auto-restore on page reload**: Images and voice notes now restore automatically when a chat is loaded, using the `CHAT_CHANGED` event. The `/phone-ui` slash command is no longer needed after page reload.
- **Fix diagonal spinner drift**: The overlay spinner during variant generation drifted diagonally due to a CSS `transform` conflict between `translate()` centering and `rotate()` animation. Switched to `margin: auto` centering.

### Improvements

- **Bolder overlay buttons**: All image overlay buttons (carousel arrows, edit, gallery save) increased from 28px to 36px with higher contrast backgrounds for better visibility.
- **Remove loading placeholder spinner**: Removed the loading spinner shown during initial image generation in favor of SillyTavern's built-in toast notification.

## 1.2.1

### Security

- **Sanitize slash command arguments**: Image prompts and voice note text passed to `/imagine` and `/speak` are now sanitized to prevent pipe `|` characters from being interpreted as command chaining by SillyTavern's slash command parser.
- **Escape voice name in `/speak`**: Strip double quotes from the character name to prevent quote breakout in the voice parameter.
- **Escape image URL in HTML**: Image `src` attributes are now HTML-escaped to prevent attribute injection from crafted URLs in stored chat data.

## 1.2.0

### Bug Fixes

- **Fix duplicate VN player rendering**: When the LLM's inline placeholder HTML didn't match what `findPlaceholder` expected, the extension would append a working player at the bottom while the static placeholder remained visible. Now uses a multi-tier fallback (saved ref → broadened search → VN position marker → append) and cleans up orphan placeholders after insertion.

### Known Issues

- ~~**Restore on page reload fails silently**~~: Fixed in 1.3.0.

## 1.1.0

### New Features

- **Image prompt editor**: Pencil edit button overlaid on images (appears on hover) opens an inline editor to modify the prompt. "Save" updates the prompt; "Save & Generate" regenerates the image with the new prompt.
- **Voice notes**: `[VN]...[/VN]` tags are replaced with interactive waveform players that play back via TTS using the character's voice. Includes an edit button to modify the speech text and re-play.
- **`/phone-ui` slash command**: Manually re-process all character messages when the extension fails to trigger automatically.
- **Spinner overlay**: A spinning indicator is shown on the dimmed image during variant generation (carousel right arrow and Save & Generate).
- **Voice note loading state**: Play button shows a spinner while TTS is rendering.
- **Duration estimate**: Voice note player displays an estimated duration based on word count.

### Improvements

- Updated installation docs with SillyTavern UI install method (paste repo URL).
- Added troubleshooting entry for manually re-triggering the extension.

## 1.0.0

- Initial release
- Image generation from `[IMG]` tags with carousel navigation and variant generation
- Media persistence in chat history via `message.extra.phoneMedia`
- Restore on reload without re-generating

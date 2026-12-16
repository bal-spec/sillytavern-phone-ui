import { eventSource, event_types, chat, saveChatConditional, saveChatDebounced, name2, getRequestHeaders, saveSettingsDebounced } from '../../../../script.js';
import { extension_settings, getContext } from '../../../extensions.js';
import { executeSlashCommandsWithOptions } from '../../../slash-commands.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';
import { SlashCommandArgument, ARGUMENT_TYPE } from '../../../slash-commands/SlashCommandArgument.js';
import { callGenericPopup, POPUP_TYPE } from '../../../popup.js';

const MODULE_NAME = 'phone-ui';
const PHONE_UI_VERSION = '1.9.0';   // keep in step with manifest.json

/** SillyTavern applies a character's image-prompt prefix only in a 1:1 chat — its
 *  getCharacterPrefix() returns '' the moment a group is selected. So in any group chat a
 *  photo is generated with no description of the people in it, and the generator invents
 *  strangers. Prepend the prefix ourselves, for whoever the prompt actually names.
 *  Source: the per-character prompt in Image Generation settings, else the card's own
 *  sd_character_prompt field. Nothing is invented here; with neither set, nothing changes. */
// A model that writes "a stunning woman with long dark wavy hair" names no one, so nothing was added and the
// generator drew a stranger. A photo with no one named is taken to be of whoever sent it.
function appearancePrefix(prompt, sender = '') {
    try {
        const ctx = getContext();
        const chars = ctx.characters || [];
        const group = (ctx.groups || []).find(g => g.id === ctx.groupId);
        const pool = group
            ? (group.members || []).map(av => chars.find(c => c.avatar === av)).filter(Boolean)
            : (chars[ctx.characterId] ? [chars[ctx.characterId]] : []);
        const esc = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const seen = new Set(), out = [];
        for (const c of pool) {
            const name = String(c.name || '').trim();
            const first = name.split(/\s+/)[0];
            if (!first) continue;
            if (!new RegExp(`\\b(?:${esc(name)}|${esc(first)})\\b`, 'i').test(prompt)) continue;
            const key = String(c.avatar || '').replace(/\.[^/.]+$/, '');
            const desc = String(
                (extension_settings.sd?.character_prompts || {})[key]
                || c.data?.extensions?.sd_character_prompt?.positive
                || '').trim();
            if (desc && !seen.has(desc)) { seen.add(desc); out.push(desc); }
        }
        if (!out.length && sender) {
            const c = pool.find(x => String(x.name || '').trim().toLowerCase() === String(sender).trim().toLowerCase());
            const key = String(c?.avatar || '').replace(/\.[^/.]+$/, '');
            const desc = String((extension_settings.sd?.character_prompts || {})[key] || c?.data?.extensions?.sd_character_prompt?.positive || '').trim();
            if (desc) out.push(desc);
        }
        return out.join(', ');
    } catch (e) { console.warn(`[${MODULE_NAME}] appearance prefix:`, e); return ''; }
}

/** The slash command for one image, with whoever it names described. */
function imagineCommand(prompt, sender = '') {
    const prefix = appearancePrefix(prompt, sender);
    const full = prefix ? `${prefix}, ${prompt}` : prompt;
    if (prefix) console.log(`[${MODULE_NAME}] image prompt prefixed with appearance: ${prefix.slice(0, 80)}`);
    return `/imagine quiet=true gallery=false ${sanitizeForSlashCommand(full)}`;
}
const IMG_TAG_REGEX = /\[IMG\]\s*([\s\S]*?)\s*\[\/IMG\]/gi;
const VN_TAG_REGEX = /\[VN\]\s*([\s\S]*?)\s*\[\/VN\]/gi;
const STRIP_IMG_TAGS_REGEX = /\[IMG\][\s\S]*?\[\/IMG\]/gi; // used for message.mes stripping (VN tags kept for edit flow)

const BAR_HEIGHTS = [8, 14, 6, 18, 10, 16, 7, 12, 5, 15, 9, 13];

/** Extension settings (persisted in settings.json). `photosCollapsed`: whether a photo
 *  without its own remembered state renders folded to its caption bar. */
function settings() {
    if (!extension_settings[MODULE_NAME]) extension_settings[MODULE_NAME] = {};
    const s = extension_settings[MODULE_NAME];
    if (typeof s.photosCollapsed !== 'boolean') s.photosCollapsed = false;
    return s;
}

/** A photo's collapsed state: its own remembered choice, else the default. */
function isCollapsed(media) {
    return typeof media?.collapsed === 'boolean' ? media.collapsed : settings().photosCollapsed;
}

/** Lightbox singleton for full-size image viewing (uses <dialog> for top-layer rendering) */
let lightboxEl = null;

/**
 * Get or create the lightbox dialog element.
 * @returns {HTMLDialogElement}
 */
function getLightbox() {
    if (lightboxEl) return lightboxEl;

    lightboxEl = document.createElement('dialog');
    lightboxEl.className = 'phone-lightbox';

    const img = document.createElement('img');
    img.className = 'phone-lightbox-img';
    lightboxEl.appendChild(img);

    document.body.appendChild(lightboxEl);

    // Close on backdrop click
    lightboxEl.addEventListener('click', (e) => {
        if (e.target === lightboxEl) {
            lightboxEl.close();
        }
    });

    return lightboxEl;
}

/**
 * Open the lightbox with the given image URL.
 * @param {string} url
 */
function openLightbox(url) {
    const lb = getLightbox();
    lb.querySelector('.phone-lightbox-img').src = url;
    lb.showModal();
}

/** Track messages we've already processed */
const processedMessages = new Set();

/**
 * Build waveform bars HTML.
 * @returns {string}
 */
function buildWaveformBars() {
    return BAR_HEIGHTS.map(h =>
        `<span class="phone-vn-bar" style="height:${h}px;"></span>`,
    ).join('');
}

/**
 * Estimate TTS duration from text. Assumes ~150 words per minute.
 * @param {string} text
 * @returns {number} seconds (minimum 2)
 */
function estimateTtsDuration(text) {
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    return Math.max(2, Math.round(words / 2.5));
}

/**
 * Format seconds as m:ss.
 * @param {number} seconds
 * @returns {string}
 */
function formatDuration(seconds) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
}

/**
 * Sanitize text for use in slash command arguments.
 * Strips pipe characters that could chain commands.
 * @param {string} text
 * @returns {string}
 */
function sanitizeForSlashCommand(text) {
    return text.replace(/\|/g, ',');
}

/**
 * Escape a string for safe use in an HTML attribute.
 * @param {string} str
 * @returns {string}
 */
function escapeHtmlAttr(str) {
    return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Save an image to the character gallery by fetching it and re-uploading.
 * @param {string} imageUrl - The server-relative URL of the image (e.g. /user/images/foo.png)
 * @returns {Promise<void>}
 */
/**
 * The gallery folder a message's photo belongs in: its sender's, as SillyTavern's own Gallery resolves it
 * (a custom folder set for that card, else the card's name). `name2` is not the sender in a group chat — every
 * scene in a group was filed under whoever happened to be current, or under no character at all. A photo the
 * Narrator posts goes to the chat's one character, when there is exactly one.
 * @param {object} message
 * @returns {string}
 */
function galleryFolderFor(message) {
    const ctx = getContext();
    const chars = ctx.characters || [];
    const folders = extension_settings.gallery?.folders || {};
    const folderOf = (c) => (c ? (folders[c.avatar] ?? c.name) : '');
    let ch = chars.find(c => message?.original_avatar && c.avatar === message.original_avatar)
        || chars.find(c => message?.name && c.name === message.name);
    if (!ch || /^narrator$/i.test(ch.name || '')) {
        const group = (ctx.groups || []).find(g => g.id === ctx.groupId);
        const members = (group?.members || []).map(av => chars.find(c => c.avatar === av)).filter(c => c && !/^narrator$/i.test(c.name || ''));
        if (members.length === 1) ch = members[0];
        else if (!ch) return name2 || '';
    }
    return folderOf(ch);
}

async function saveImageToGallery(imageUrl, folder = '') {
    const response = await fetch(imageUrl);
    if (!response.ok) throw new Error(`Failed to fetch image: ${response.status}`);

    const blob = await response.blob();
    const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
    });

    const ext = imageUrl.split('.').pop().split('?')[0] || 'png';
    const charName = folder || name2 || '';

    const uploadResponse = await fetch('/api/images/upload', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            image: base64,
            format: ext,
            ch_name: charName,
        }),
    });

    if (!uploadResponse.ok) {
        const err = await uploadResponse.json().catch(() => ({}));
        throw new Error(err.error || 'Gallery upload failed');
    }
}

/** A photo box the model drew itself: a leaf element whose whole text is a placeholder word,
 *  usually a styled black rectangle sitting inside its own hand-built phone card. The model
 *  writes one of these AND an [IMG] tag out in the prose, so the anchor placed at the tag's
 *  position is beside the card while the box inside it stays empty — which is what "the photo
 *  is not appearing in the text message" looks like. */
const PHOTO_BOX_TEXT = /^[\s\[\(<]*(?:\uD83D\uDCF8|\uD83D\uDCF7|\uD83D\uDDBC\uFE0F?)?\s*(?:photo|image|img|picture|pic|attachment|sent a photo|photo attached)\s*(?:here)?\s*[\]\)>.]*$/i;
function modelPhotoBoxes(mesText) {
    const out = [];
    mesText.find('div, span, td, p').each(function () {
        const el = $(this);
        if (el.children().length) return;                                  // leaves only
        if (el.closest('.phone-img-wrapper, .phone-vn-wrapper').length) return;
        if (el.is('[data-phone-img], [data-phone-vn]')) return;            // a real anchor, handled above
        if (PHOTO_BOX_TEXT.test(el.text().trim())) out.push(el);
    });
    return out;
}

/**
 * Find the Nth placeholder element in the rendered message by data attribute,
 * falling back to content-based matching.
 * @param {JQuery} mesText - The .mes_text element
 * @param {string} dataAttr - e.g. 'data-phone-img'
 * @param {number} index - The index to find
 * @param {string} fallbackContent - Content to search for (emoji)
 * @returns {JQuery|null}
 */
function findPlaceholder(mesText, dataAttr, index, fallbackContent) {
    const isVn = dataAttr === 'data-phone-vn';

    // Try exact data attribute match first. Where more than one matches — a model-written
    // placeholder inside the phone bubble and a bare one in the prose — take the DEEPEST: the
    // shallow one is loose in the message, the nested one is inside the thread where it belongs.
    const pool = mesText.find(`[${dataAttr}="${index}"]`).toArray().map(el => $(el));
    // A box the model drew inside its own phone card counts as a candidate too, and being
    // nested it wins the depth rule below — the anchor we put at the [IMG] tag is a direct
    // child of the message, out in the prose.
    if (!isVn) {
        const box = modelPhotoBoxes(mesText)[index];
        if (box) pool.push(box);
    }
    if (pool.length === 1) return pool[0];
    if (pool.length > 1) {
        let best = pool[0], bestDepth = -1;
        for (const el of pool) {
            const depth = el.parentsUntil(mesText).length;
            if (depth > bestDepth) { bestDepth = depth; best = el; }
        }
        return best;
    }

    if (isVn) {
        // Try any [data-phone-vn] attribute (LLM may use wrong index value)
        const anyVnAttr = mesText.find('[data-phone-vn]').not('.phone-vn-wrapper [data-phone-vn]');
        if (anyVnAttr.length) return anyVnAttr.eq(Math.min(index, anyVnAttr.length - 1));

        // Try DOMPurify-prefixed class (LLM mimicking extension HTML)
        const byCustomClass = mesText.find('[class*="custom-phone-vn"]').not('.phone-vn-wrapper [class*="custom-phone-vn"]');
        if (byCustomClass.length) return byCustomClass.eq(Math.min(index, byCustomClass.length - 1));
    }

    // Fallback: find by content — prefer innermost matching element for VN
    const candidates = [];
    mesText.find('div').each(function () {
        const el = $(this);
        if (el.closest('.phone-vn-wrapper, .phone-img-wrapper').length) return;
        const text = el.text();
        if (text.includes(fallbackContent) && !el.find('[class^="phone-"]').length) {
            if (isVn) {
                // Prefer innermost: skip if a child div also matches
                const childMatch = el.find('div').filter(function () {
                    return $(this).text().includes(fallbackContent);
                });
                if (childMatch.length) return;
            }
            candidates.push(el);
        }
    });

    if (isVn && !candidates.length) {
        // Also match elements containing "Voice note" text
        mesText.find('div').each(function () {
            const el = $(this);
            if (el.closest('.phone-vn-wrapper, .phone-img-wrapper').length) return;
            if (/voice\s*note/i.test(el.text()) && !el.find('[class^="phone-"]').length) {
                const childMatch = el.find('div').filter(function () {
                    return /voice\s*note/i.test($(this).text());
                });
                if (childMatch.length) return;
                candidates.push(el);
            }
        });
    }

    if (candidates[index]) return $(candidates[index]);

    return null;
}

/**
 * Restore a previously generated image into its placeholder.
 * @param {JQuery} mesText
 * @param {object} media - { urls, activeIndex, type, prompt } or legacy { url, type, prompt }
 * @param {number} index
 */
function restoreImage(mesText, media, index) {
    const placeholder = findPlaceholder(mesText, 'data-phone-img', index, '\uD83D\uDCF8');
    if (media.deleted) {   // kept as an empty slot so the photos after it keep their numbers
        if (placeholder) placeholder.replaceWith(DELETED_SLOT); else mesText.append(DELETED_SLOT);
        return;
    }
    const urls = media.urls || [media.url];
    const activeIndex = media.activeIndex || 0;
    const currentUrl = urls[activeIndex] || urls[0];
    const savedIndices = media.savedToGallery || [];
    const container = buildImageContainer(currentUrl, media.prompt, urls.length, activeIndex, savedIndices, isCollapsed(media));
    if (placeholder) {
        placeholder.replaceWith(container);
        return;
    }
    // No anchor (a message from before anchors were kept, or an edit that removed it): put the
    // photo at the end of the phone block it belongs to, never after the whole message.
    const home = mesText.find('[data-phone-thread], .phone-thread').last();
    const fallback = home.length ? home : lastPhoneBlock(mesText);
    (fallback.length ? fallback : mesText).append(container);
    return fallback.length ? true : false;
}


// ---------- earlier photos: numbered for the model, and sent again by number ----------
// A photo's prompt leaves the message once it is made, so later turns never knew which photos existed: a cue like
// "she sends him the earlier picture" made a NEW photo, which rarely matched. Every photo in the chat now has a
// number (its order in the chat, deleted ones still counted so the numbers stay put), the model is shown the latest
// few before each reply, and [IMG]#3[/IMG] shows photo 3 again instead of generating one.
const RESEND_RE = /^\s*(?:resend|re-send|send again|again|same(?:\s+as)?)?\s*(?:photo|picture|pic)?\s*#\s*(\d+)\b/i;   // a note after the number is fine
function chatPhotos(upTo = chat.length) {
    const out = [];
    for (let m = 0; m < Math.min(upTo, chat.length); m++) {
        const media = chat[m]?.extra?.phoneMedia;
        if (!media || chat[m].is_system) continue;
        const keys = Object.keys(media).filter(k => !k.startsWith('vn')).sort((a, b) => Number(a) - Number(b));
        for (const k of keys) {
            const x = media[k];
            if (!x || x.type !== 'image') continue;
            const urls = x.urls || (x.url ? [x.url] : []);
            out.push({ no: out.length + 1, mesId: m, sender: chat[m].name || '', url: urls[x.activeIndex || 0] || urls[0] || '',
                prompt: String(x.prompt || ''), gone: !!x.deleted || !urls.length, resent: x.resentFrom !== undefined });
        }
    }
    return out;
}
const PHOTO_LIST_KEY = 'phone_ui_earlier_photos';
function updatePhotoList() {
    try {
        const ctx = getContext();
        const shown = chatPhotos().filter(p => !p.gone && !p.resent).slice(-8);
        const text = !shown.length ? '' :
            'PHOTOS ALREADY SENT IN THIS CHAT (newest last):\n' +
            shown.map(p => `#${p.no} — from ${p.sender || 'someone'}: ${p.prompt.replace(/\s+/g, ' ').trim().slice(0, 160)}`).join('\n') +
            '\nTo send one of these again — "the earlier picture", "that photo", forwarding it to someone else — write ' +
            '[IMG]#<number>[/IMG] (for example [IMG]#' + shown[shown.length - 1].no + '[/IMG]) with its placeholder as usual. ' +
            'That shows the same photo; no new one is made. Write a full prompt only for a photo that has not been taken yet.';
        ctx.setExtensionPrompt(PHOTO_LIST_KEY, text, 1, 2, false, 0);   // in chat, 2 deep, as system
    } catch (err) { console.warn(`[${MODULE_NAME}] could not list earlier photos`, err); }
}

const DELETED_SLOT = '<div class="phone-img-wrapper phone-img-deleted" style="display:none"></div>';

/** Delete a photo: only the version on screen, or the whole photo. The message keeps an empty slot for it, so it is
 *  not generated again and the photos after it keep their places. The files stay in user/images. */
async function deletePhoto(wrapper, messageId, i) {
    const media = chat[messageId]?.extra?.phoneMedia?.[i];
    if (!media) return;
    if (media.url && !media.urls) { media.urls = [media.url]; media.activeIndex = 0; delete media.url; }
    const n = (media.urls || []).length;
    const res = await callGenericPopup(n > 1 ? `Delete this photo? It has ${n} versions.` : 'Delete this photo?', POPUP_TYPE.CONFIRM, '', {
        okButton: 'Delete the photo', cancelButton: 'Cancel',
        customButtons: n > 1 ? [{ text: 'Only this version', result: 2 }] : [],
    });
    if (res === 2) {
        const at = media.activeIndex || 0;
        media.urls.splice(at, 1);
        media.savedToGallery = (media.savedToGallery || []).filter(x => x !== at).map(x => (x > at ? x - 1 : x));
        media.activeIndex = Math.min(at, media.urls.length - 1);
        const fold = wrapper.hasClass('collapsed');
        wrapper.replaceWith(buildImageContainer(media.urls[media.activeIndex], media.prompt, media.urls.length, media.activeIndex, media.savedToGallery, fold));
    } else if (res === POPUP_TYPE.CONFIRM || res === 1 || res === true) {
        chat[messageId].extra.phoneMedia[i] = { type: 'image', prompt: media.prompt, urls: [], deleted: true };
        wrapper.replaceWith(DELETED_SLOT);
    } else return;
    bindCarouselHandlers($(`#chat .mes[mesid="${messageId}"] .mes_text`), messageId);
    await saveChatConditional();
}

/** The innermost container that looks like a rendered phone screen: the deepest element that
 *  holds message bubbles. Used only when a photo has lost its anchor. */
function lastPhoneBlock(mesText) {
    let best = $();
    mesText.find('div').each(function () {
        const el = $(this);
        if (el.closest('.phone-img-wrapper, .phone-vn-wrapper').length) return;
        const style = (el.attr('style') || '').replace(/\s/g, '');
        const bubbles = el.children('div').filter(function () {
            return /border-radius:1[0-9]px|border-radius:18px/.test(($(this).attr('style') || '').replace(/\s/g, ''));
        });
        if (bubbles.length >= 2 || /flex-direction:column/.test(style) && bubbles.length) best = el;
    });
    return best;
}

/**
 * Build the interactive image container HTML with carousel navigation.
 * @param {string} url
 * @param {string} prompt
 * @param {number} totalImages
 * @param {number} activeIndex
 * @param {number[]} savedIndices - Indices of variants already saved to gallery
 * @returns {string}
 */
function buildImageContainer(url, prompt, totalImages = 1, activeIndex = 0, savedIndices = [], collapsed = settings().photosCollapsed) {
    const escapedPrompt = $('<span>').text(prompt).html();
    const caption = $('<span>').text(String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 70)).html();
    const hideLeft = activeIndex === 0 ? ' style="display:none;"' : '';
    const counterText = totalImages > 1 ? `${activeIndex + 1}/${totalImages}` : '';
    const counterHidden = totalImages <= 1 ? ' style="display:none;"' : '';
    const isSaved = savedIndices.includes(activeIndex);
    const saveIcon = isSaved ? '&#10003;' : '&#8615;';
    const savedClass = isSaved ? ' saved' : '';
    return `<div class="phone-img-wrapper${collapsed ? ' collapsed' : ''}">
        <div class="phone-img-bar" title="${collapsed ? 'Show the photo' : 'Hide the photo'}"><span class="phone-img-bar-caret"></span><span class="phone-img-bar-label">Photo</span><span class="phone-img-bar-caption">${caption}</span><span class="phone-img-delete-btn" title="Delete this photo">&#128465;</span></div>
        <div class="phone-img-container">
            <img class="phone-img" src="${escapeHtmlAttr(url)}" alt="Generated image" />
            <button class="phone-img-nav phone-img-nav-left"${hideLeft} title="Previous">\u2039</button>
            <button class="phone-img-nav phone-img-nav-right" title="Next">\u203A</button>
            <span class="phone-img-counter"${counterHidden}>${counterText}</span>
            <button class="phone-img-gallery-btn${savedClass}" title="${isSaved ? 'Saved to gallery' : 'Save to gallery'}">${saveIcon}</button>
            <button class="phone-img-edit-btn" title="Edit prompt">&#9998;</button>
        </div>
        <div class="phone-img-editor" style="display:none;">
            <textarea class="phone-img-editor-textarea">${escapedPrompt}</textarea>
            <div class="phone-img-editor-actions">
                <button class="phone-img-save-btn">Save</button>
                <button class="phone-img-save-gen-btn">Save &amp; Generate</button>
            </div>
        </div>
    </div>`;
}

/**
 * Build a loading placeholder HTML.
 * @returns {string}
 */
function buildLoadingPlaceholder() {
    return `<div class="phone-img-wrapper"></div>`;
}

/**
 * Build the interactive voice note player HTML.
 * @param {string} vnText - The voice note text for the editor
 * @returns {string}
 */
function buildVoiceNotePlayer(vnText) {
    const escapedText = $('<span>').text(vnText).html();
    const duration = formatDuration(estimateTtsDuration(vnText));
    return `<div class="phone-vn-wrapper">
        <div class="phone-vn-container">
            <button class="phone-vn-play-btn" title="Play voice note">&#9654;</button>
            <div class="phone-vn-waveform">${buildWaveformBars()}</div>
            <span class="phone-vn-duration">${duration}</span>
            <button class="phone-vn-edit-btn" title="Edit voice note text">&#9998;</button>
        </div>
        <div class="phone-vn-editor" style="display:none;">
            <textarea class="phone-vn-editor-textarea">${escapedText}</textarea>
            <div class="phone-vn-editor-actions">
                <button class="phone-vn-save-btn">Save</button>
                <button class="phone-vn-save-play-btn">Save &amp; Play</button>
            </div>
        </div>
    </div>`;
}

/**
 * Strip [IMG]...[/IMG] and [VN]...[/VN] spans from the DOM using Range API.
 * Works across element boundaries (tags split by <br>, <em>, etc.).
 * Preserves all event bindings on unrelated elements.
 * Inserts an invisible marker span at each tag position before deletion, so media
 * can be placed exactly where the tag sat — the v1.4 marker contract: the model
 * only writes the tags; placeholder HTML is optional and legacy.
 * @param {JQuery} mesText
 * @returns {{imgMarkers: HTMLElement[], vnMarkers: HTMLElement[]}} Position markers per kind
 */
function stripTagsFromDOM(mesText) {
    const root = mesText[0];
    const tagNames = ['IMG', 'VN'];
    const vnMarkers = [];
    const imgMarkers = [];

    for (const tag of tagNames) {
        const openPattern = `[${tag}]`;
        const closePattern = `[/${tag}]`;

        // Repeat until no more pairs found
        while (true) {
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
            let openNode = null, openOffset = -1;
            let closeNode = null, closeOffset = -1;
            let textNode;

            while ((textNode = walker.nextNode())) {
                const val = textNode.nodeValue;
                if (!openNode) {
                    const idx = val.indexOf(openPattern);
                    if (idx !== -1) {
                        openNode = textNode;
                        openOffset = idx;
                    }
                }
                if (openNode) {
                    const idx = textNode.nodeValue.indexOf(closePattern);
                    if (idx !== -1) {
                        closeNode = textNode;
                        closeOffset = idx + closePattern.length;
                        break;
                    }
                }
            }

            if (!openNode || !closeNode) break;

            // Insert an invisible position marker before deleting, for both kinds.
            {
                const marker = document.createElement('span');
                marker.className = tag === 'VN' ? 'phone-vn-marker' : 'phone-img-marker';
                marker.style.display = 'none';
                const originalOpenNode = openNode;
                const originalOpenOffset = openOffset;
                openNode.parentNode.insertBefore(marker, openNode.splitText(openOffset));
                // Recalculate: splitting moved content to a new text node
                const newTextNode = marker.nextSibling;
                openNode = newTextNode;
                openOffset = 0;
                // If the whole tag lived in ONE text node (plain prose), the close
                // position was measured on the node we just truncated — retarget it to
                // the remainder node or Range.setEnd throws IndexSizeError.
                if (closeNode === originalOpenNode) {
                    closeNode = newTextNode;
                    closeOffset -= originalOpenOffset;
                }
                (tag === 'VN' ? vnMarkers : imgMarkers).push(marker);
            }

            const range = document.createRange();
            range.setStart(openNode, openOffset);
            range.setEnd(closeNode, closeOffset);
            range.deleteContents();

            // Clean up empty text nodes left behind
            if (openNode.parentNode && openNode.nodeValue === '') openNode.remove();
            if (closeNode !== openNode && closeNode.parentNode && closeNode.nodeValue === '') closeNode.remove();
        }
    }

    return { imgMarkers, vnMarkers };
}

/**
 * Remove static LLM-generated VN placeholder elements that weren't replaced
 * by the interactive player. Cleans up orphan placeholders to prevent duplicates.
 * @param {JQuery} mesText
 */
function removeStaticVnPlaceholders(mesText) {
    // Remove elements with data-phone-vn attribute not inside a .phone-vn-wrapper
    mesText.find('[data-phone-vn]').each(function () {
        if (!$(this).closest('.phone-vn-wrapper').length) $(this).remove();
    });

    // Remove DOMPurify-prefixed VN classes not inside a .phone-vn-wrapper
    mesText.find('[class*="custom-phone-vn"]').each(function () {
        if (!$(this).closest('.phone-vn-wrapper').length) $(this).remove();
    });

    // Remove divs with "Voice note" + ▶ text that aren't part of .phone-vn-wrapper
    mesText.find('div').each(function () {
        const el = $(this);
        if (el.closest('.phone-vn-wrapper').length) return;
        const text = el.text();
        if (/voice\s*note/i.test(text) && text.includes('\u25B6') && !el.find('.phone-vn-wrapper').length) {
            el.remove();
        }
    });

    // Clean up position markers
    mesText.find('.phone-vn-marker').remove();
    mesText.find('.phone-img-marker').remove();
}

/**
 * Clean voice note text for TTS by removing non-verbal expressions.
 * Strips italicized content (*laughs*, _sighs_) which represents
 * paralinguistic or emotional expressions not meant to be spoken.
 * @param {string} text
 * @returns {string}
 */
function cleanVnTextForTts(text) {
    return text
        .replace(/\*[^*]+\*/g, '')
        .replace(/_[^_]+_/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

/**
 * Main handler for CHARACTER_MESSAGE_RENDERED.
 * @param {number} messageId
 */
async function onCharacterMessageRendered(messageId) {
    if (processedMessages.has(messageId)) return;

    const message = chat[messageId];
    if (!message || message.is_user || message.is_system) return;

    const messageText = message.mes;
    if (!messageText) return;

    const messageElement = $(`#chat .mes[mesid="${messageId}"]`);
    const mesText = messageElement.find('.mes_text');
    if (!mesText.length) return;

    // Check for restore vs first-gen
    const hasImgTags = /\[IMG\]/i.test(messageText);
    const hasVnTags = /\[VN\]/i.test(messageText);
    const phoneMedia = message.extra?.phoneMedia;

    // VN tags now persist in message.mes, so VN restore is detected by having phoneMedia vn entries
    const hasVnMedia = phoneMedia && Object.keys(phoneMedia).some(k => k.startsWith('vn'));
    const hasImgMedia = phoneMedia && Object.keys(phoneMedia).some(k => !k.startsWith('vn'));

    // IMG restore: no IMG tags in mes but phoneMedia has image entries (tags were stripped on first gen)
    // VN restore: VN tags in mes AND phoneMedia has vn entries (tags kept, media already generated)
    const imgNeedsGen = hasImgTags;
    const vnNeedsGen = hasVnTags && !hasVnMedia;

    // Restore mode — nothing needs first-gen processing
    if (!imgNeedsGen && !vnNeedsGen && phoneMedia && Object.keys(phoneMedia).length > 0) {
        processedMessages.add(messageId);
        const { vnMarkers } = stripTagsFromDOM(mesText);
        for (const [idxStr, media] of Object.entries(phoneMedia)) {
            if (media.type === 'image') {
                const idx = parseInt(idxStr, 10);
                restoreImage(mesText, media, idx);
            }
            if (media.type === 'voice_note') {
                const idx = parseInt(idxStr.replace('vn', ''), 10);
                restoreVoiceNote(mesText, media, idx, messageId, vnMarkers);
            }
        }
        removeStaticVnPlaceholders(mesText);
        bindCarouselHandlers(mesText, messageId);
        return;
    }

    if (!hasImgTags && !hasVnTags) return;

    processedMessages.add(messageId);

    // Collect all matches
    const imgMatches = [...messageText.matchAll(IMG_TAG_REGEX)];
    const vnMatches = [...messageText.matchAll(VN_TAG_REGEX)];

    if (!message.extra) message.extra = {};
    if (!message.extra.phoneMedia) message.extra.phoneMedia = {};

    // Replace each [IMG] tag with a durable anchor at its own position, rather than deleting it —
    // deleting left nothing in message.mes to restore against, so after a reload the photo was
    // appended to the end of the message, outside the phone block.
    // BUT only when the message has no placeholder of its own. The model usually writes its own
    // <div data-phone-img> INSIDE the phone bubble and an [IMG] tag in the prose; adding an anchor
    // for that tag created a second placeholder earlier in the message, and the photo went to it —
    // landing in the prose instead of the thread, which is the very fault the anchor was for.
    const modelPlaced = /data-phone-img/i.test(message.mes);
    let imgAnchor = 0;
    message.mes = message.mes
        .replace(IMG_TAG_REGEX, () => modelPlaced ? '' : `<div data-phone-img="${imgAnchor++}"></div>`)
        .trim();

    // Collect VN placeholder references BEFORE stripTagsFromDOM (which may delete them)
    const vnPlaceholderRefs = vnMatches.map((_, i) => findPlaceholder(mesText, 'data-phone-vn', i, '\u25B6'));

    // Strip from rendered DOM — returns VN position markers
    const { imgMarkers, vnMarkers } = stripTagsFromDOM(mesText);

    // Process voice notes (non-blocking — user clicks to play)
    for (let i = 0; i < vnMatches.length; i++) {
        const vnText = vnMatches[i][1].trim();
        if (!vnText) continue;

        console.log(`[${MODULE_NAME}] Found [VN] tag #${i} in message ${messageId}`);

        const playerHtml = buildVoiceNotePlayer(vnText);
        let inserted = false;

        // Try saved placeholder reference (if still in DOM)
        const savedRef = vnPlaceholderRefs[i];
        if (savedRef && savedRef[0]?.isConnected) {
            savedRef.replaceWith(playerHtml);
            inserted = true;
        }

        // Try improved findPlaceholder
        if (!inserted) {
            const placeholder = findPlaceholder(mesText, 'data-phone-vn', i, '\u25B6');
            if (placeholder) {
                placeholder.replaceWith(playerHtml);
                inserted = true;
            }
        }

        // Try VN marker from stripTagsFromDOM
        if (!inserted && vnMarkers[i]?.isConnected) {
            $(vnMarkers[i]).replaceWith(playerHtml);
            inserted = true;
        }

        // Fallback: append to end
        if (!inserted) {
            mesText.append(playerHtml);
        }

        // Bind click-to-play and edit handler on the newly inserted player
        const wrapper = mesText.find('.phone-vn-wrapper').eq(i);
        const player = wrapper.find('.phone-vn-container');
        bindVoiceNotePlayer(player, messageId, i);
        bindVnEditHandler(wrapper, messageId, i);

        message.extra.phoneMedia[`vn${i}`] = { type: 'voice_note', text: vnText };
    }

    // Clean up any remaining LLM-generated static VN placeholders
    removeStaticVnPlaceholders(mesText);

    // Process images sequentially
    for (let i = 0; i < imgMatches.length; i++) {
        const prompt = imgMatches[i][1].trim();
        if (!prompt) continue;

        // [IMG]#3[/IMG]: photo 3 sent again — the same picture, nothing generated.
        const ref = prompt.match(RESEND_RE);
        const earlier = ref ? chatPhotos(messageId).find(p => p.no === Number(ref[1]) && !p.gone) : null;
        if (ref) {
            const ph = findPlaceholder(mesText, 'data-phone-img', i, '\uD83D\uDCF8');
            if (earlier) {
                const fold = settings().photosCollapsed;
                const html = buildImageContainer(earlier.url, earlier.prompt, 1, 0, [], fold);
                if (ph) ph.replaceWith(html); else if (imgMarkers[i]?.isConnected) $(imgMarkers[i]).replaceWith(html); else mesText.append(html);
                message.extra.phoneMedia[i] = { urls: [earlier.url], type: 'image', prompt: earlier.prompt, activeIndex: 0, collapsed: fold, resentFrom: earlier.no };
                console.log(`[${MODULE_NAME}] [IMG] tag #${i} in message ${messageId} sends photo #${earlier.no} again`);
            } else {
                // A number with no photo behind it: say so rather than invent a picture of nothing.
                message.extra.phoneMedia[i] = { type: 'image', prompt, urls: [], deleted: true };
                if (ph) ph.replaceWith(DELETED_SLOT);
                try { toastr.warning(`The reply sent photo ${prompt.trim()} again, but this chat has no such photo.`, 'Phone UI', { timeOut: 8000 }); } catch { /* no toastr */ }
            }
            continue;
        }

        console.log(`[${MODULE_NAME}] Found [IMG] tag #${i} in message ${messageId}: ${prompt.substring(0, 80)}...`);

        const placeholder = findPlaceholder(mesText, 'data-phone-img', i, '\uD83D\uDCF8');

        // Insert an empty wrapper to reserve the image's layout slot. Priority:
        // legacy model-authored placeholder div -> the tag's own position marker
        // (v1.4 marker contract) -> append at the end as a last resort.
        const loadingHtml = buildLoadingPlaceholder();
        if (placeholder) {
            placeholder.replaceWith(loadingHtml);
        } else if (imgMarkers[i]?.isConnected) {
            $(imgMarkers[i]).replaceWith(loadingHtml);
        } else {
            mesText.append(loadingHtml);
        }
        const loadingWrapper = mesText.find('.phone-img-wrapper').not(':has(.phone-img)').last();

        try {
            const result = await executeSlashCommandsWithOptions(
                imagineCommand(prompt, message?.name),
                { handleParserErrors: true, handleExecutionErrors: true },
            );

            const imageUrl = result?.pipe;
            if (!imageUrl) {
                // Surface the REAL failure: the generic box hid whether this was a
                // command error, an empty pipe, or a provider refusal.
                console.warn(`[${MODULE_NAME}] /imagine returned no image URL for tag #${i}`, {
                    isError: result?.isError, errorMessage: result?.errorMessage,
                    pipe: result?.pipe, promptHead: prompt.slice(0, 80),
                });
                try { toastr.warning(`Image failed: ${result?.errorMessage || 'no URL returned'} — click the box to retry`, 'Phone UI', { timeOut: 8000 }); } catch { /* no toastr */ }
                message.extra.phoneMedia[i] = { type: 'image', prompt, urls: [], failed: true };
                const failBox = $('<div class="phone-img-wrapper"><div class="phone-img-loading phone-img-retry" style="cursor:pointer">Image generation failed — click to retry</div></div>');
                failBox.find('.phone-img-retry').on('click', async function () {
                    $(this).text('Retrying…');
                    const r2 = await executeSlashCommandsWithOptions(
                        imagineCommand(prompt, message?.name),
                        { handleParserErrors: true, handleExecutionErrors: true },
                    );
                    if (r2?.pipe) {
                        message.extra.phoneMedia[i] = { urls: [r2.pipe], type: 'image', prompt, activeIndex: 0 };
                        const fold = $(this).closest('.phone-img-wrapper').hasClass('collapsed') || isCollapsed(message.extra.phoneMedia[i]);
                        $(this).closest('.phone-img-wrapper').replaceWith(buildImageContainer(r2.pipe, prompt, 1, 0, [], fold));
                        bindCarouselHandlers(mesText, messageId);
                        await saveChatConditional();
                    } else {
                        console.warn(`[${MODULE_NAME}] retry also failed`, { isError: r2?.isError, errorMessage: r2?.errorMessage });
                        $(this).text('Image generation failed — click to retry');
                    }
                });
                loadingWrapper.replaceWith(failBox);
                continue;
            }

            console.log(`[${MODULE_NAME}] Image #${i} generated: ${imageUrl}`);

            const bornCollapsed = settings().photosCollapsed;
            const containerHtml = buildImageContainer(imageUrl, prompt, 1, 0, [], bornCollapsed);
            loadingWrapper.replaceWith(containerHtml);

            message.extra.phoneMedia[i] = { urls: [imageUrl], type: 'image', prompt, activeIndex: 0, collapsed: bornCollapsed };
        } catch (error) {
            // The last silent branch: record + retry box here too, so no failure
            // path can consume a tag and leave nothing actionable behind.
            console.error(`[${MODULE_NAME}] Failed to generate image #${i}:`, error);
            try { toastr.warning(`Image failed: ${error?.message || error} — click the box to retry`, 'Phone UI', { timeOut: 8000 }); } catch { /* no toastr */ }
            message.extra.phoneMedia[i] = { type: 'image', prompt, urls: [], failed: true };
            const failBox2 = $('<div class="phone-img-wrapper"><div class="phone-img-loading phone-img-retry" style="cursor:pointer">Image generation failed — click to retry</div></div>');
            failBox2.find('.phone-img-retry').on('click', async function () {
                $(this).text('Retrying…');
                const r2 = await executeSlashCommandsWithOptions(
                    imagineCommand(prompt, message?.name),
                    { handleParserErrors: true, handleExecutionErrors: true },
                );
                if (r2?.pipe) {
                    message.extra.phoneMedia[i] = { urls: [r2.pipe], type: 'image', prompt, activeIndex: 0 };
                    const fold = $(this).closest('.phone-img-wrapper').hasClass('collapsed') || isCollapsed(message.extra.phoneMedia[i]);
                        $(this).closest('.phone-img-wrapper').replaceWith(buildImageContainer(r2.pipe, prompt, 1, 0, [], fold));
                    bindCarouselHandlers(mesText, messageId);
                    await saveChatConditional();
                } else {
                    $(this).text('Image generation failed — click to retry');
                }
            });
            loadingWrapper.replaceWith(failBox2);
        }
    }

    // Bind carousel navigation handlers
    bindCarouselHandlers(mesText, messageId);

    await saveChatConditional();
    console.log(`[${MODULE_NAME}] Processed message ${messageId}: ${imgMatches.length} images, ${vnMatches.length} voice notes`);
}

/**
 * Restore a voice note placeholder with an interactive player.
 * @param {JQuery} mesText
 * @param {object} media
 * @param {number} index
 * @param {number} messageId
 * @param {HTMLElement[]} [vnMarkers] - Position markers from stripTagsFromDOM
 */
function restoreVoiceNote(mesText, media, index, messageId, vnMarkers) {
    const playerHtml = buildVoiceNotePlayer(media.text);
    let inserted = false;

    // Try findPlaceholder (improved with broader VN matching)
    const placeholder = findPlaceholder(mesText, 'data-phone-vn', index, '\u25B6');
    if (placeholder) {
        placeholder.replaceWith(playerHtml);
        inserted = true;
    }

    // Try VN marker from stripTagsFromDOM
    if (!inserted && vnMarkers?.[index]?.isConnected) {
        $(vnMarkers[index]).replaceWith(playerHtml);
        inserted = true;
    }

    // Fallback: append to end
    if (!inserted) {
        mesText.append(playerHtml);
    }

    const wrapper = mesText.find('.phone-vn-wrapper').last();
    if (wrapper.length) {
        const player = wrapper.find('.phone-vn-container');
        bindVoiceNotePlayer(player, messageId, index);
        bindVnEditHandler(wrapper, messageId, index);
    }
}

/**
 * Wait for the TTS audio element to finish playback.
 * @returns {Promise<void>}
 */
// Wait for ST's TTS audio element to exist and have a source, so we can track the
// note /speak just started — up to timeoutMs, polling. Returns the element or null.
function pollForTtsAudio(timeoutMs) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        const tick = () => {
            const el = document.getElementById('tts_audio');
            if (el && el.src) return resolve(el);
            if (Date.now() - t0 > timeoutMs) return resolve(el || null);
            setTimeout(tick, 100);
        };
        tick();
    });
}

function waitForTtsPlayback() {
    const audioEl = document.getElementById('tts_audio');

    if (!audioEl) {
        const resolved = Promise.resolve();
        return { started: resolved, ended: resolved };
    }

    let resolveStarted, resolveEnded;
    const started = new Promise((r) => { resolveStarted = r; });
    const ended = new Promise((r) => { resolveEnded = r; });

    let hasStarted = false;

    const cleanup = () => {
        audioEl.removeEventListener('play', onPlay);
        audioEl.removeEventListener('ended', onEnded);
        audioEl.removeEventListener('error', onError);
        clearTimeout(timeout);
    };

    const onPlay = () => {
        hasStarted = true;
        resolveStarted();
    };
    const onEnded = () => { cleanup(); resolveEnded(); };
    const onError = () => { cleanup(); resolveStarted(); resolveEnded(); };

    audioEl.addEventListener('play', onPlay);
    audioEl.addEventListener('ended', onEnded);
    audioEl.addEventListener('error', onError);

    // Safety timeout — if nothing plays within 15s, resolve anyway
    const timeout = setTimeout(() => {
        if (!hasStarted) { cleanup(); resolveStarted(); resolveEnded(); }
    }, 15000);

    return { started, ended };
}

/**
 * Bind click-to-play handler on a voice note player element.
 * Reads current text from phoneMedia so edits are reflected without re-binding.
 * @param {JQuery} player
 * @param {number} messageId
 * @param {number} vnIndex
 */
function bindVoiceNotePlayer(player, messageId, vnIndex) {
    const playBtn = player.find('.phone-vn-play-btn');
    const waveform = player.find('.phone-vn-waveform');

    playBtn.off('click').on('click', async function () {
        if (playBtn.hasClass('playing') || playBtn.hasClass('loading')) return;

        playBtn.addClass('loading').empty();

        try {
            const message = chat[messageId];
            const vnText = message?.extra?.phoneMedia?.[`vn${vnIndex}`]?.text;
            if (!vnText) {
                console.warn(`[${MODULE_NAME}] No voice note text found for vn${vnIndex}`);
                return;
            }
            // In a GROUP chat name2 isn't the message's speaker — use the message's own
            // character name so the voice note plays in that character's assigned voice.
            const voice = message?.name || name2 || 'default';
            const ttsText = cleanVnTextForTts(vnText);
            if (!ttsText) {
                console.warn(`[${MODULE_NAME}] Voice note text empty after cleaning`);
                return;
            }
            // Fire TTS FIRST so ST's #tts_audio element exists; grabbing it beforehand
            // (before any note had played this session) attached listeners to nothing
            // and swallowed the first press. Then track the element /speak produced.
            const speakPromise = executeSlashCommandsWithOptions(
                `/speak voice="${voice.replace(/"/g, '')}" ${sanitizeForSlashCommand(ttsText)}`,
                { handleParserErrors: true, handleExecutionErrors: true },
            );
            const audioEl = await pollForTtsAudio(4000);
            playBtn.removeClass('loading').addClass('playing').html('&#9646;&#9646;');
            waveform.addClass('playing');
            if (audioEl && !audioEl.ended) {
                await new Promise((resolve) => {
                    const done = () => {
                        audioEl.removeEventListener('ended', done);
                        audioEl.removeEventListener('error', done);
                        resolve();
                    };
                    audioEl.addEventListener('ended', done);
                    audioEl.addEventListener('error', done);
                    // safety net: never hang the button if 'ended' is missed
                    setTimeout(done, Math.max(5000, ttsText.length * 90));
                });
            }
            await speakPromise.catch(() => {});
        } catch (error) {
            console.error(`[${MODULE_NAME}] Voice note playback failed:`, error);
        } finally {
            playBtn.removeClass('playing loading').html('&#9654;');
            waveform.removeClass('playing');
        }
    });
}

/**
 * Replace the content of the Nth [VN]...[/VN] tag in message text.
 * @param {string} mes - The message text
 * @param {number} index - Which VN tag to replace (0-based)
 * @param {string} newText - The new content
 * @returns {string}
 */
function replaceNthVnTag(mes, index, newText) {
    let count = 0;
    // Use a fresh regex to avoid lastIndex issues with the global VN_TAG_REGEX
    const regex = /\[VN\]\s*([\s\S]*?)\s*\[\/VN\]/gi;
    return mes.replace(regex, (match, content) => {
        if (count++ === index) {
            return `[VN]${newText}[/VN]`;
        }
        return match;
    });
}

/**
 * Bind edit button and save handlers on a voice note wrapper.
 * @param {JQuery} wrapper - The .phone-vn-wrapper element
 * @param {number} messageId
 * @param {number} vnIndex
 */
function bindVnEditHandler(wrapper, messageId, vnIndex) {
    const editBtn = wrapper.find('.phone-vn-edit-btn');
    const editor = wrapper.find('.phone-vn-editor');
    const textarea = wrapper.find('.phone-vn-editor-textarea');
    const saveBtn = wrapper.find('.phone-vn-save-btn');
    const savePlayBtn = wrapper.find('.phone-vn-save-play-btn');

    editBtn.off('click').on('click', function () {
        if (editor.is(':visible')) {
            editor.hide();
        } else {
            // Refresh textarea with current text from phoneMedia
            const message = chat[messageId];
            const currentText = message?.extra?.phoneMedia?.[`vn${vnIndex}`]?.text || '';
            textarea.val(currentText);
            editor.show();
        }
    });

    async function saveVnText() {
        const newText = textarea.val().trim();
        if (!newText) return;

        const message = chat[messageId];
        if (!message) return;

        // Update phoneMedia
        if (message.extra?.phoneMedia?.[`vn${vnIndex}`]) {
            message.extra.phoneMedia[`vn${vnIndex}`].text = newText;
        }

        // Update [VN] tag in message.mes
        message.mes = replaceNthVnTag(message.mes, vnIndex, newText);

        editor.hide();
        wrapper.find('.phone-vn-duration').text(formatDuration(estimateTtsDuration(newText)));
        await saveChatConditional();
        console.log(`[${MODULE_NAME}] Updated VN text for vn${vnIndex} in message ${messageId}`);
    }

    saveBtn.off('click').on('click', async function () {
        await saveVnText();
    });

    savePlayBtn.off('click').on('click', async function () {
        await saveVnText();

        // Trigger playback with the new text
        const playBtn = wrapper.find('.phone-vn-play-btn');
        playBtn.trigger('click');
    });
}

/**
 * Bind edit button and save handlers on an image wrapper.
 * @param {JQuery} wrapper - The .phone-img-wrapper element
 * @param {number} messageId
 * @param {number} imgIndex
 */
function bindImageEditHandler(wrapper, messageId, imgIndex) {
    const editBtn = wrapper.find('.phone-img-edit-btn');
    const editor = wrapper.find('.phone-img-editor');
    const textarea = wrapper.find('.phone-img-editor-textarea');
    const saveBtn = wrapper.find('.phone-img-save-btn');
    const saveGenBtn = wrapper.find('.phone-img-save-gen-btn');

    editBtn.off('click').on('click', function () {
        if (editor.is(':visible')) {
            editor.hide();
        } else {
            const message = chat[messageId];
            const currentPrompt = message?.extra?.phoneMedia?.[imgIndex]?.prompt || '';
            textarea.val(currentPrompt);
            editor.show();
        }
    });

    saveBtn.off('click').on('click', async function () {
        const newPrompt = textarea.val().trim();
        if (!newPrompt) return;

        const message = chat[messageId];
        if (!message?.extra?.phoneMedia?.[imgIndex]) return;

        message.extra.phoneMedia[imgIndex].prompt = newPrompt;
        editor.hide();
        await saveChatConditional();
        console.log(`[${MODULE_NAME}] Updated prompt for image #${imgIndex} in message ${messageId}`);
    });

    saveGenBtn.off('click').on('click', async function () {
        const newPrompt = textarea.val().trim();
        if (!newPrompt) return;

        const message = chat[messageId];
        const media = message?.extra?.phoneMedia?.[imgIndex];
        if (!media) return;

        media.prompt = newPrompt;
        editor.hide();

        const container = wrapper.find('.phone-img-container');
        const img = container.find('.phone-img');
        const leftBtn = container.find('.phone-img-nav-left');
        const rightBtn = container.find('.phone-img-nav-right');
        const counter = container.find('.phone-img-counter');

        img.addClass('fading');
        const spinner = $('<div class="phone-img-overlay-spinner"></div>');
        container.append(spinner);
        editBtn.prop('disabled', true);
        rightBtn.prop('disabled', true);

        try {
            const result = await executeSlashCommandsWithOptions(
                imagineCommand(newPrompt, chat[messageId]?.name),
                { handleParserErrors: true, handleExecutionErrors: true },
            );

            const newUrl = result?.pipe;
            if (newUrl) {
                media.urls.push(newUrl);
                media.activeIndex = media.urls.length - 1;
                img.attr('src', newUrl);
                counter.text(`${media.activeIndex + 1}/${media.urls.length}`).show();
                leftBtn.show();
                await saveChatConditional();
                console.log(`[${MODULE_NAME}] Generated new image with updated prompt for #${imgIndex} in message ${messageId}`);
            }
        } catch (error) {
            console.error(`[${MODULE_NAME}] Image generation failed:`, error);
        } finally {
            img.removeClass('fading');
            spinner.remove();
            editBtn.prop('disabled', false);
            rightBtn.prop('disabled', false);
        }
    });
}

/**
 * Bind carousel navigation handlers on all image containers within a message.
 * @param {JQuery} mesText
 * @param {number} messageId
 */
function bindCarouselHandlers(mesText, messageId) {
    mesText.find('.phone-img-wrapper').each(function (i) {
        const wrapper = $(this);
        const container = wrapper.find('.phone-img-container');
        const img = container.find('.phone-img');
        const leftBtn = container.find('.phone-img-nav-left');
        const rightBtn = container.find('.phone-img-nav-right');
        const counter = container.find('.phone-img-counter');
        const galleryBtn = container.find('.phone-img-gallery-btn');

        bindImageEditHandler(wrapper, messageId, i);

        wrapper.find('.phone-img-delete-btn').off('click').on('click', function (ev) {
            ev.stopPropagation();   // the bar it sits in folds the photo
            deletePhoto(wrapper, messageId, i).catch(e => console.error(`[${MODULE_NAME}] delete photo:`, e));
        });

        // Caption bar: fold the photo to one line, or unfold it. Remembered per photo
        // with the message, so a reload shows it the way it was left.
        wrapper.find('.phone-img-bar').off('click').on('click', function () {
            const media = chat[messageId]?.extra?.phoneMedia?.[i];
            const now = !wrapper.hasClass('collapsed');
            wrapper.toggleClass('collapsed', now);
            $(this).attr('title', now ? 'Show the photo' : 'Hide the photo');
            if (media) { media.collapsed = now; saveChatDebounced(); }
        });

        // Gallery save button
        galleryBtn.off('click').on('click', async function () {
            if (galleryBtn.hasClass('saved') || galleryBtn.hasClass('saving')) return;

            const message = chat[messageId];
            const media = message?.extra?.phoneMedia?.[i];
            if (!media) return;

            const currentUrl = img.attr('src');
            galleryBtn.addClass('saving').empty();

            try {
                await saveImageToGallery(currentUrl, galleryFolderFor(message));

                if (!media.savedToGallery) media.savedToGallery = [];
                const idx = media.activeIndex ?? 0;
                if (!media.savedToGallery.includes(idx)) {
                    media.savedToGallery.push(idx);
                }

                // Flash checkmark bright, then settle into dimmed saved state
                galleryBtn.removeClass('saving').html('&#10003;').css('color', '#25d366');
                setTimeout(() => {
                    galleryBtn.addClass('saved').attr('title', 'Saved to gallery');
                }, 1500);

                await saveChatConditional();
                console.log(`[${MODULE_NAME}] Saved image #${i} variant ${media.activeIndex} to gallery for message ${messageId}`);
            } catch (error) {
                console.error(`[${MODULE_NAME}] Gallery save failed:`, error);
                galleryBtn.removeClass('saving').addClass('error').html('&#8615;');
                setTimeout(() => galleryBtn.removeClass('error'), 1500);
            }
        });

        // Click image to open lightbox
        img.off('click.lightbox').on('click.lightbox', function () {
            openLightbox($(this).attr('src'));
        });

        leftBtn.off('click').on('click', function () {
            const message = chat[messageId];
            const media = message?.extra?.phoneMedia?.[i];
            if (!media) return;

            // Migrate legacy format
            if (media.url && !media.urls) {
                media.urls = [media.url];
                media.activeIndex = 0;
                delete media.url;
            }

            if (media.activeIndex <= 0) return;

            media.activeIndex--;
            img.attr('src', media.urls[media.activeIndex]);
            counter.text(`${media.activeIndex + 1}/${media.urls.length}`);
            leftBtn.toggle(media.activeIndex > 0);

            // Sync gallery save button state
            const isSaved = (media.savedToGallery || []).includes(media.activeIndex);
            galleryBtn.toggleClass('saved', isSaved)
                .html(isSaved ? '&#10003;' : '&#8615;')
                .attr('title', isSaved ? 'Saved to gallery' : 'Save to gallery')
                .css('color', '');
        });

        rightBtn.off('click').on('click', async function () {
            const message = chat[messageId];
            const media = message?.extra?.phoneMedia?.[i];
            if (!media) return;

            // Migrate legacy format
            if (media.url && !media.urls) {
                media.urls = [media.url];
                media.activeIndex = 0;
                delete media.url;
            }

            const isLast = media.activeIndex >= media.urls.length - 1;

            if (!isLast) {
                // Navigate to next existing image
                media.activeIndex++;
                img.attr('src', media.urls[media.activeIndex]);
                counter.text(`${media.activeIndex + 1}/${media.urls.length}`).show();
                leftBtn.show();

                // Sync gallery save button state
                const isSaved = (media.savedToGallery || []).includes(media.activeIndex);
                galleryBtn.toggleClass('saved', isSaved)
                    .html(isSaved ? '&#10003;' : '&#8615;')
                    .attr('title', isSaved ? 'Saved to gallery' : 'Save to gallery')
                    .css('color', '');
                return;
            }

            // Generate a new image variant
            img.addClass('fading');
            const spinner = $('<div class="phone-img-overlay-spinner"></div>');
            container.append(spinner);
            rightBtn.prop('disabled', true);

            try {
                const result = await executeSlashCommandsWithOptions(
                    imagineCommand(media.prompt, chat[messageId]?.name),
                    { handleParserErrors: true, handleExecutionErrors: true },
                );

                const newUrl = result?.pipe;
                if (newUrl) {
                    media.urls.push(newUrl);
                    media.activeIndex = media.urls.length - 1;
                    img.attr('src', newUrl);
                    counter.text(`${media.activeIndex + 1}/${media.urls.length}`).show();
                    leftBtn.show();

                    // New variant starts unsaved
                    galleryBtn.removeClass('saved').html('&#8615;').attr('title', 'Save to gallery').css('color', '');

                    await saveChatConditional();
                    console.log(`[${MODULE_NAME}] Generated variant #${media.activeIndex} for image #${i} in message ${messageId}`);
                }
            } catch (error) {
                console.error(`[${MODULE_NAME}] Image generation failed:`, error);
            } finally {
                img.removeClass('fading');
                spinner.remove();
                rightBtn.prop('disabled', false);
            }
        });
    });
}

/**
 * Reprocess all character messages to restore images and voice notes.
 */
async function reprocessAllMessages() {
    processedMessages.clear();
    for (let i = 0; i < chat.length; i++) {
        const message = chat[i];
        if (!message || message.is_user || message.is_system) continue;
        await onCharacterMessageRendered(i);
    }
}

// Restore images and voice notes when a chat is loaded
eventSource.on(event_types.CHAT_CHANGED, () => {
    processedMessages.clear();
    // Delay to ensure DOM is rendered by printMessages()
    requestAnimationFrame(() => reprocessAllMessages());
});

// A swipe. Photos are kept in message.extra, and SillyTavern starts a NEW swipe with the extra of the one it
// replaces — so a photo from one reply came back on every later swipe, even a reply with no phone in it, where it
// had nowhere to go and was tacked on after the message. A new swipe (the slot past the last) starts with no photos;
// the old swipe keeps its own (SillyTavern saved a copy of its extra). Swiping back to an existing reply redraws
// that reply without a "rendered" event, so its photos are put back here.
eventSource.on(event_types.MESSAGE_SWIPED, (messageId) => {
    processedMessages.delete(messageId);
    const message = chat[messageId];
    if (!message) return;
    const fresh = Array.isArray(message.swipes) && message.swipe_id >= message.swipes.length;
    if (fresh) { if (message.extra?.phoneMedia) delete message.extra.phoneMedia; return; }
    setTimeout(() => onCharacterMessageRendered(messageId), 50);
});

// An edit redraws the message from its text, which wiped the photo and voice-note players off the page until the
// chat was reloaded. Put them back from what the message keeps.
eventSource.on(event_types.MESSAGE_UPDATED, (messageId) => {
    processedMessages.delete(Number(messageId));
    setTimeout(() => onCharacterMessageRendered(Number(messageId)), 50);
});

// Swipe- and script-produced generations don't reliably fire
// CHARACTER_MESSAGE_RENDERED, so tags in regenerated content sat raw until a
// chat reload. When any generation ends, give the DOM a beat and process the
// last message if it needs it (the processed-set makes this idempotent).
eventSource.on(event_types.GENERATION_ENDED, () => {
    setTimeout(() => {
        const lastId = chat.length - 1;
        if (lastId < 0) return;
        // Only process if CHARACTER_MESSAGE_RENDERED didn't already handle it —
        // deleting + reprocessing here races that path and double-renders (a duplicate
        // VN/image appended at the end when its tag is already a player). Swipes clear
        // the flag via MESSAGE_SWIPED, so regenerated content still reprocesses.
        if (!processedMessages.has(lastId)) onCharacterMessageRendered(lastId);
    }, 400);
});

// Main listener
eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);

// The list of earlier photos is refreshed before every reply and when a chat opens.
eventSource.on(event_types.GENERATION_STARTED, () => updatePhotoList());
eventSource.on(event_types.CHAT_CHANGED, () => updatePhotoList());

// Slash command to manually re-process messages
SlashCommandParser.addCommandObject(SlashCommand.fromProps({
    name: 'phone-ui',
    callback: async () => {
        await reprocessAllMessages();
        return 'Reprocessed all messages';
    },
    helpString: 'Re-process all character messages for [IMG] and [VN] tags. Use when the extension fails to trigger automatically.',
}));

// Fold or unfold every photo in the chat, and make that the default for new ones.
SlashCommandParser.addCommandObject(SlashCommand.fromProps({
    name: 'phone-photos',
    callback: async (_args, value) => {
        const v = String(value || '').trim().toLowerCase();
        if (!v) return settings().photosCollapsed ? 'collapsed' : 'expanded';
        if (v !== 'collapsed' && v !== 'expanded') return 'Usage: /phone-photos collapsed | expanded';
        const collapsed = v === 'collapsed';
        settings().photosCollapsed = collapsed;
        saveSettingsDebounced();
        let n = 0;
        for (const message of chat) {
            const pm = message?.extra?.phoneMedia;
            if (!pm) continue;
            for (const media of Object.values(pm)) {
                if (media?.type === 'image') { media.collapsed = collapsed; n++; }
            }
        }
        $('#chat .phone-img-wrapper').toggleClass('collapsed', collapsed)
            .find('.phone-img-bar').attr('title', collapsed ? 'Show the photo' : 'Hide the photo');
        if (n) await saveChatConditional();
        return `Photos ${v} (${n} in this chat; new photos start ${v}).`;
    },
    unnamedArgumentList: [
        SlashCommandArgument.fromProps({ description: 'collapsed | expanded — omit to read the current default', typeList: [ARGUMENT_TYPE.STRING], enumList: ['collapsed', 'expanded'] }),
    ],
    helpString: 'Fold every photo in this chat to its caption bar (or unfold them), and make that the default for new photos. Click any photo\'s bar to toggle just that one.',
}));

// SillyTavern imports an extension from a FIXED url with no cache-buster, so a browser can
// keep running an old copy after an update. Log the version: if this line does not match the
// manifest, the page is stale and needs a hard reload.
console.log(`[${MODULE_NAME}] v${PHONE_UI_VERSION} loaded — listening for [IMG] and [VN] tags`);

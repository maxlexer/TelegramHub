import type { TgMessage } from "./schema";

export type MediaKind =
  | "photo" | "document" | "voice" | "audio" | "video" | "video_note" | "animation" | "sticker";
export type TextKind = "text" | "location" | "venue" | "contact" | "unsupported";
export type Kind = MediaKind | TextKind;

export interface Content {
  kind: Kind;
  /** Message body for text kinds, caption for media. */
  text: string | null;
  /** Set for media kinds only. We never download or upload bytes. */
  fileId: string | null;
  /**
   * Text kinds only: makes `text[offset, offset + length)` open this user's profile when tapped
   * (a `text_mention` entity, the way to mention someone without a username). Offsets are
   * UTF-16 code units, which is what Telegram and JS string indices both count.
   */
  mention?: { offset: number; length: number; userId: number };
}

export const TEXT_LIMIT = 4096;
export const CAPTION_LIMIT = 1024;
export const EDITED_SUFFIX = " ✏️ edited";

const CAPTIONABLE: readonly Kind[] = ["photo", "document", "voice", "audio", "video", "animation"];
// Order matters: an animation message also carries `document`.
const MEDIA_ORDER = ["animation", "document", "voice", "audio", "video", "video_note", "sticker"] as const;
const UNSUPPORTED = ["poll", "dice", "game", "invoice", "story", "paid_media", "giveaway", "checklist"] as const;

export const isMedia = (c: Content): boolean => c.fileId !== null;
export const isCaptionable = (kind: string): boolean => (CAPTIONABLE as readonly string[]).includes(kind);

export function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  let cut = value.slice(0, max - 1);
  // Do not leave half of a surrogate pair behind.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

export const textContent = (body: string): Content => ({ kind: "text", text: clip(body, TEXT_LIMIT), fileId: null });

const mapLink = (lat: number, lng: number) => `https://maps.google.com/?q=${lat},${lng}`;

/** Returns null for service messages (topic created, user joined, ...), which are never relayed. */
export function extractContent(msg: TgMessage): Content | null {
  if (msg.text !== undefined) return { kind: "text", text: msg.text, fileId: null };
  const caption = msg.caption ?? null;

  const largest = msg.photo?.[msg.photo.length - 1];
  if (largest) return { kind: "photo", text: caption, fileId: largest.file_id };

  for (const kind of MEDIA_ORDER) {
    const file = msg[kind];
    if (file) return { kind, text: isCaptionable(kind) ? caption : null, fileId: file.file_id };
  }

  // A venue message also carries `location`, so it is checked first.
  if (msg.venue) {
    const { title, address, location } = msg.venue;
    return { kind: "venue", text: `📍 ${title}\n${address}\n${mapLink(location.latitude, location.longitude)}`, fileId: null };
  }
  if (msg.location) {
    return { kind: "location", text: `📍 Location\n${mapLink(msg.location.latitude, msg.location.longitude)}`, fileId: null };
  }
  if (msg.contact) {
    const name = [msg.contact.first_name, msg.contact.last_name].filter(Boolean).join(" ");
    return { kind: "contact", text: `👤 Contact: ${name}\n${msg.contact.phone_number}`, fileId: null };
  }
  const other = UNSUPPORTED.find((key) => msg[key] !== undefined);
  return other ? { kind: "unsupported", text: `[unsupported: ${other}]`, fileId: null } : null;
}

/**
 * Puts a label on a mirrored message. Returns the messages to send in order;
 * the last one is the content itself and is the one to remember.
 */
export function withLabel(content: Content, label: string): Content[] {
  if (!isMedia(content)) {
    const joined = `${label}\n${content.text ?? ""}`;
    return joined.length <= TEXT_LIMIT ? [{ ...content, text: joined }] : [textContent(label), content];
  }
  if (isCaptionable(content.kind)) {
    const joined = content.text ? `${label}\n${content.text}` : label;
    if (joined.length <= CAPTION_LIMIT) return [{ ...content, text: joined }];
  }
  return [textContent(label), content];
}

export function markEdited(value: string | null, max: number): string {
  if (!value) return EDITED_SUFFIX.trim();
  return clip(value, max - EDITED_SUFFIX.length) + EDITED_SUFFIX;
}

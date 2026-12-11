/**
 * S22: downloads are saved under the capture's name, for the owner and for a share link alike.
 *
 * The header follows RFC 6266: `filename` carries an ASCII version for old clients, and `filename*`
 * (RFC 8187) carries the UTF-8 name whenever the ASCII version differs from it. Each of the two is made safe
 * as its last step, because folding to ASCII can bring back what was removed: a fullwidth quote becomes `"`,
 * `…` becomes `...` and `CÓN` becomes the device name `CON`. Nothing usable left means "spatial-capture".
 */
const FALLBACK = "spatial-capture";
/** ext4 and APFS allow 255 bytes of UTF-8 in a file name; NTFS allows 255 UTF-16 units, which is never fewer. */
const MAX_NAME_BYTES = 255;
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i;
const utf8 = new TextEncoder();
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * `text` made safe as the stem of a file named `<stem>.<extension>` on any file system: no control, lone
 * surrogate or bidi control characters (an override could disguise the extension), none of the characters
 * Windows refuses (quotes and path separators among them), no leading or trailing dots or spaces, not a
 * Windows device name, and cut between characters as a reader sees them so that the whole name fits in
 * MAX_NAME_BYTES. "" when nothing usable is left.
 */
function safeStem(text: string, extension: string): string {
  const cleaned = text
    .replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, "")
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/ {2,}/g, " ")
    .replace(/^[ .]+/, "");
  let room = MAX_NAME_BYTES - utf8.encode(`.${extension}`).length;
  let fitted = "";
  for (const { segment } of graphemes.segment(cleaned)) {
    room -= utf8.encode(segment).length;
    if (room < 0) break;
    fitted += segment;
  }
  const stem = fitted.replace(/[ .]+$/, "");
  return DEVICE_NAME.test(stem) ? "" : stem;
}

const extValue = (value: string) => encodeURIComponent(value).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function contentDisposition(name: string, extension: string): string {
  const stem = safeStem(name.normalize("NFC"), extension) || FALLBACK;
  const ascii = safeStem(stem.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]+|%/g, "_"), extension);
  const asciiStem = /[a-z0-9]/i.test(ascii) ? ascii : FALLBACK;
  const header = `attachment; filename="${asciiStem}.${extension}"`;
  return asciiStem === stem ? header : `${header}; filename*=UTF-8''${extValue(`${stem}.${extension}`)}`;
}

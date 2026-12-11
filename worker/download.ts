/**
 * S22: downloads are saved under the capture's name, for the owner and for a share link alike.
 *
 * The name is the owner's free text, so it is made safe for any file system first: no control, lone
 * surrogate or bidi control characters (an override could disguise the extension), none of the characters
 * Windows refuses (path separators among them), no leading or trailing dots or spaces, at most
 * MAX_STEM characters, and not a Windows device name. Nothing usable left means "spatial-capture".
 *
 * The header follows RFC 6266: `filename` carries an ASCII version for old clients, and `filename*`
 * (RFC 8187) carries the UTF-8 name whenever the ASCII version differs from it.
 */
const FALLBACK = "spatial-capture";
const MAX_STEM = 100;
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

export function downloadStem(name: string): string {
  const cleaned = name.normalize("NFC")
    .replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, "")
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/ {2,}/g, " ");
  const stem = Array.from(cleaned).slice(0, MAX_STEM).join("").replace(/^[ .]+|[ .]+$/g, "");
  return stem && !DEVICE_NAME.test(stem) ? stem : FALLBACK;
}

function asciiStem(stem: string): string {
  const ascii = stem.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]+|%/g, "_");
  return /[a-z0-9]/i.test(ascii) ? ascii : FALLBACK;
}

const extValue = (value: string) => encodeURIComponent(value).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function contentDisposition(name: string, extension: string): string {
  const stem = downloadStem(name);
  const ascii = asciiStem(stem);
  const header = `attachment; filename="${ascii}.${extension}"`;
  return ascii === stem ? header : `${header}; filename*=UTF-8''${extValue(`${stem}.${extension}`)}`;
}

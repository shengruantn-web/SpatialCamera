/** S27. Accept only the bounded ZIP profile emitted by the designated Mac processor.
 * Check the capture and image IDs, archive directory and transport hash without inflating
 * the model on the edge. The offline verifier checks pixels, model hashes and projections. */
export const MAX_RESEARCH_BYTES = 90 * 1024 * 1024;
const MANIFEST_LIMIT = 256 * 1024;
const MANIFEST_NAME = "manifest.json";
const HEADER = 30 + MANIFEST_NAME.length;
const DIRECTORY_LIMIT = 24 * 1024; // <= 206 short, ASCII names, no comments or extra fields
const HEX = /^[a-f0-9]{64}$/;
const decode = (v: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(v);
type Source = { id: string; mime: string };

/** Only the v1 emitter's stored first member is parsed. Never use an uploaded path to fetch a file. */
function readManifest(head: Uint8Array, captureId: string, images: Source[]) {
  if (head.length < HEADER) return null;
  const view = new DataView(head.buffer, head.byteOffset, head.length);
  const bytes = view.getUint32(18, true);
  if (view.getUint32(0, true) !== 0x04034b50 || view.getUint32(6, true) !== 0 // no flags or compression
      || bytes !== view.getUint32(22, true) || bytes > MANIFEST_LIMIT || HEADER + bytes > head.length
      || view.getUint32(26, true) !== MANIFEST_NAME.length || decode(head.subarray(30, HEADER)) !== MANIFEST_NAME) return null;
  const manifest = JSON.parse(decode(head.subarray(HEADER, HEADER + bytes)));
  if (manifest?.version !== 1 || manifest.capture_id !== captureId || typeof manifest.ply_sha256 !== "string"
      || !HEX.test(manifest.ply_sha256) || !Array.isArray(manifest.frames) || manifest.frames.length !== images.length) return null;

  const files = manifest.files;
  const names = ["sparse/cameras.bin", "sparse/images.bin", "sparse/points3D.bin"];
  if (files?.["sparse/rigs.bin"] || files?.["sparse/frames.bin"]) names.push("sparse/rigs.bin", "sparse/frames.bin");
  let registered = 0;
  for (const [i, image] of images.entries()) {
    const frame = manifest.frames[i];
    if (frame?.id !== image.id || typeof frame.registered !== "boolean") return null;
    if (frame.registered) {
      const path = `images/frame_${String(i).padStart(5, "0")}.${image.mime === "image/jpeg" ? "jpg" : "png"}`;
      if (frame.path !== path) return null;
      names.push(path);
      registered++;
    }
  }
  if (!registered || !files || Object.keys(files).length !== names.length) return null;
  const entries = new Map([[MANIFEST_NAME, bytes]]);
  let expanded = 0;
  for (const name of names) {
    const file = files[name];
    if (!Number.isSafeInteger(file?.bytes) || file.bytes <= 0 || typeof file.sha256 !== "string" || !HEX.test(file.sha256)) return null;
    expanded += file.bytes;
    entries.set(name, file.bytes);
  }
  if (expanded > 346 * 1024 * 1024) return null;
  return { entries, plyHash: manifest.ply_sha256 as string };
}

/** The final ZIP32 record points to the central directory, entirely within our bounded tail. */
function checkDirectory(tail: Uint8Array, length: number, entries: Map<string, number>) {
  const view = new DataView(tail.buffer, tail.byteOffset, tail.length);
  const end = tail.length - 22;
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50 || view.getUint32(end + 4, true) !== 0
      || view.getUint16(end + 8, true) !== entries.size || view.getUint16(end + 10, true) !== entries.size
      || view.getUint16(end + 20, true) !== 0) return false;
  const directory = view.getUint32(end + 16, true);
  let at = directory - (length - tail.length);
  if (at < 0 || at + view.getUint32(end + 12, true) !== end) return false;
  let local = 0;
  while (at < end) {
    if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50 || view.getUint16(at + 8, true)
        || view.getUint32(at + 30, true) || view.getUint32(at + 42, true) !== local) return false;
    const n = view.getUint16(at + 28, true);
    const name = decode(tail.subarray(at + 46, at + 46 + n));
    const method = view.getUint16(at + 10, true);
    if ((local === 0) !== (name === MANIFEST_NAME) || entries.get(name) !== view.getUint32(at + 24, true)
        || (method !== 0 && !(method === 8 && name.startsWith("sparse/")))) return false;
    entries.delete(name);
    local += 30 + n + view.getUint32(at + 20, true);
    at += 46 + n;
  }
  return at === end && entries.size === 0 && local === directory;
}

/** Hash incrementally so a 90 MiB PLY or archive is never buffered in Worker memory. */
export function digestCheck(expected: string) {
  // This project also loads DOM types. Only the Worker runtime adds DigestStream to crypto.
  const runtime = crypto as Crypto & { DigestStream: typeof DigestStream };
  const digest = new runtime.DigestStream("SHA-256");
  const result = digest.digest.then(value =>
    Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, "0")).join("") === expected, () => false);
  const writer = digest.getWriter();
  return {
    async write(chunk: Uint8Array<ArrayBuffer>) { await writer.write(chunk); return true; },
    async end() { await writer.close(); return result; },
    abort() { writer.abort().catch(() => {}); },
  };
}

export function researchFormat(captureId: string, images: Source[], hash: string) {
  const format = {
    label: "COLMAP package", contentType: "application/zip", max: MAX_RESEARCH_BYTES, prefixBytes: HEADER + MANIFEST_LIMIT,
    invalid: "Invalid COLMAP package, frame correspondence or checksum.", plyHash: "",
    inspect(head: Uint8Array, length: number) {
      let manifest;
      try { manifest = readManifest(head, captureId, images); } catch { return null; }
      if (!manifest) return null;
      format.plyHash = manifest.plyHash;
      const entries = manifest.entries;
      const digest = digestCheck(hash);
      const tail = new Uint8Array(Math.min(length, DIRECTORY_LIMIT));
      let offset = 0;
      return {
        async write(chunk: Uint8Array<ArrayBuffer>) {
          const i = offset - (length - tail.length);
          if (i + chunk.length > 0) tail.set(chunk.subarray(Math.max(0, -i)), Math.max(0, i));
          offset += chunk.length;
          return digest.write(chunk);
        },
        async end() {
          if (!await digest.end()) return false;
          try { return checkDirectory(tail, length, entries); } catch { return false; }
        },
        abort: digest.abort,
      };
    },
  };
  return format;
}

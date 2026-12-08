export interface TextPart {
  type: "text";
  text: string;
}

export interface ImagePart {
  type: "image";
  /** Base64, so a conversation stays plain JSON for a store. */
  data: string;
  mediaType: string;
}

export interface ImageUrlPart {
  type: "image_url";
  url: string;
}

export interface FilePart {
  type: "file";
  /** Base64. */
  data: string;
  mediaType: string;
  filename?: string;
}

export type ContentPart = TextPart | ImagePart | ImageUrlPart | FilePart;

export type MessageType = "system" | "user" | "assistant" | "eval_result" | "error";

/**
 * One message of a conversation. `role` is what the model sees; `type` and
 * `at` (milliseconds) let whoever reads a stored conversation classify and
 * order messages without parsing their content.
 */
export interface Message {
  role: "system" | "user" | "assistant";
  type: MessageType;
  content: string | ContentPart[];
  at: number;
}

const ROLES = {
  system: "system",
  user: "user",
  assistant: "assistant",
  eval_result: "user",
  error: "user",
} as const;

export function message(type: MessageType, content: string | ContentPart[]): Message {
  return { role: ROLES[type], type, content, at: Date.now() };
}

export function text(value: string): TextPart {
  return { type: "text", text: value };
}

export function image(data: Uint8Array | string, mediaType: string): ImagePart {
  return { type: "image", data: base64(data), mediaType };
}

export function imageUrl(url: string | URL): ImageUrlPart {
  return { type: "image_url", url: String(url) };
}

export function file(data: Uint8Array | string, mediaType: string, filename?: string): FilePart {
  return { type: "file", data: base64(data), mediaType, ...(filename ? { filename } : {}) };
}

function base64(data: Uint8Array | string): string {
  return typeof data === "string" ? data : Buffer.from(data).toString("base64");
}

// A part by its whole shape, so an object of the application's that only
// happens to have a `type` of "text" is rendered as data, not sent as a part.
function isContentPart(value: unknown): value is ContentPart {
  if (typeof value !== "object" || value === null) return false;
  const part = value as Record<string, unknown>;
  switch (part.type) {
    case "text":
      return typeof part.text === "string";
    case "image_url":
      return typeof part.url === "string";
    case "image":
      return typeof part.data === "string" && typeof part.mediaType === "string";
    case "file":
      return (
        typeof part.data === "string" &&
        typeof part.mediaType === "string" &&
        (part.filename === undefined || typeof part.filename === "string")
      );
    default:
      return false;
  }
}

/**
 * What a caller's message becomes in the conversation: text as is, one
 * content part or a list of them as a multipart message, and anything else
 * rendered as text. Only text is truncated - cutting image bytes or a URL
 * corrupts them.
 */
export function userContent(input: unknown, maxLength: number): string | ContentPart[] {
  if (typeof input === "string") return truncateContent(input, maxLength);

  const parts = isContentPart(input)
    ? [input]
    : Array.isArray(input) && input.length > 0 && input.every(isContentPart)
      ? input
      : undefined;

  if (parts) {
    return parts.map((part) =>
      part.type === "text" ? { ...part, text: truncateContent(part.text, maxLength) } : part,
    );
  }

  return truncateContent(inspect(input), maxLength);
}

/** Renders any value as the text a model reads. */
export function inspect(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  try {
    return JSON.stringify(value, inspectReplacer, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function inspectReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  return value;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function byteLength(content: string): number {
  return encoder.encode(content).length;
}

/**
 * Cuts `content` to at most `maxLength` bytes of UTF-8 and says how many
 * were dropped. The cut never splits a character.
 */
export function truncateContent(content: string, maxLength: number): string {
  if (!Number.isFinite(maxLength)) return content;
  if (content.length * 3 <= maxLength) return content;

  const bytes = encoder.encode(content);
  if (bytes.length <= maxLength) return content;

  let cut = maxLength;
  // A cut before a continuation byte (0b10xxxxxx) splits a character: step
  // back to its first byte, at most three.
  for (let steps = 0; steps < 3 && cut > 0 && ((bytes[cut] ?? 0) & 0xc0) === 0x80; steps++) cut--;

  const kept = decoder.decode(bytes.subarray(0, cut));
  return `${kept}\n\n[... truncated ${bytes.length - cut} bytes ...]`;
}

/** Whether `value` is a string free of lone surrogates, so it survives any encoding. */
export function isWellFormedText(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed();
}

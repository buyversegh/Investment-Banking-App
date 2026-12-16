export const MAX_TICKET_ATTACHMENTS = 3;
export const MAX_TICKET_ATTACHMENT_BYTES = 1024 * 1024;

const MIME_EXTENSIONS = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"]
]);

export function validateSupportAttachments(input) {
  if (input === undefined) return { attachments: [] };
  if (!Array.isArray(input) || input.length > MAX_TICKET_ATTACHMENTS) {
    return { error: `Attach up to ${MAX_TICKET_ATTACHMENTS} images.` };
  }

  const attachments = [];
  for (const item of input) {
    if (!item || typeof item !== "object" || typeof item.dataUrl !== "string" || typeof item.name !== "string") {
      return { error: "Choose valid image attachments." };
    }
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(item.dataUrl);
    if (!match) return { error: "Attachments must be PNG, JPG, or WebP images." };

    const [, mimeType, encoded] = match;
    const buffer = Buffer.from(encoded, "base64");
    if (buffer.length === 0 || buffer.length > MAX_TICKET_ATTACHMENT_BYTES || buffer.toString("base64") !== encoded) {
      return { error: "Each attachment must be a valid image no larger than 1 MB." };
    }

    const name = item.name.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
    attachments.push({
      name: name || `attachment.${MIME_EXTENSIONS.get(mimeType)}`,
      mimeType,
      size: buffer.length,
      extension: MIME_EXTENSIONS.get(mimeType),
      buffer
    });
  }

  return { attachments };
}

// image-compress — upstream `plugins/tasks/image-compress`
//
// Upstream's plugin re-encodes oversized images before the request is relayed.
// The Workers runtime cannot do that: there is no image codec on the relay path
// and buffering a multi-MB base64 payload to fake it would only burn CPU. This
// build therefore implements the half that is real, and records the gap:
//
//   capabilities.transcode = false   (no decode / re-encode, ever)
//
// What it does:
//   * `max_bytes`: inline base64 images above the limit are rejected (413) or
//     stripped from the request (`oversize: 'reject' | 'strip'`);
//   * `max_images`: requests carrying more image parts than allowed are
//     rejected (400);
//   * `detail`: rewrites the OpenAI `image_url.detail` hint (low/high/auto),
//     the one compression lever a client can pass through;
//   * `params`: top-level hints appended for image requests (e.g.
//     `{ output_compression: 80 }` on the Images API) and never overriding a
//     key the caller already set.
//
// Requests without image parts are a no-op, so the plugin is safe globally.

import { asArrayOf, reject, imageParts, base64Bytes, isInlineImage, isObj } from './shared.js';

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Resolve one image part to `{ kind, container, field, value }`:
 *   chat     { type: 'image_url', image_url: { url, detail } }
 *   url      { type: 'input_image', image_url: 'https://…', detail? }
 *   gemini   { inline_data: { mime_type, data } }
 */
function imageView(part) {
  const raw = part.holder[part.key];
  if (isObj(raw)) {
    if (typeof raw.url === 'string') return { kind: 'chat', container: raw, field: 'url', value: raw.url };
    if (typeof raw.data === 'string') return { kind: 'gemini', container: raw, field: 'data', value: raw.data };
  }
  if (typeof raw === 'string') return { kind: 'url', container: part.holder, field: part.key, value: raw };
  return null;
}

export const IMAGE_COMPRESS_PLUGIN = Object.freeze({
  key: 'image-compress',
  name: 'Image Compress',
  label: '图片压缩策略',
  description: '图片输入策略：超限拒绝/剔除、detail 覆盖与上游压缩提示（Workers 不转码）',
  stage: 'request',
  transform: true,
  kind: 'request',
  config_schema: {
    max_bytes: { type: 'number', default: DEFAULT_MAX_BYTES },
    max_images: { type: 'number' },
    oversize: { type: 'string', default: 'reject', enum: ['reject', 'strip'] },
    detail: { type: 'string', enum: ['low', 'high', 'auto'] },
    params: { type: 'object', default: {} },
  },
  capabilities: { reject: true, rewrite_body: true, network: false, transcode: false },
  apply(ctx = {}, config = {}) {
    const body = ctx.body || {};
    const parts = imageParts(body);
    if (!parts.length) return { body, action: 'continue', notes: { images: 0 } };

    const maxBytes = Number.isFinite(Number(config.max_bytes)) ? Number(config.max_bytes) : DEFAULT_MAX_BYTES;
    const maxImages = Number(config.max_images);
    const oversize = String(config.oversize || 'reject') === 'strip' ? 'strip' : 'reject';
    const detail = config.detail === undefined ? '' : String(config.detail);

    if (Number.isFinite(maxImages) && maxImages >= 0 && parts.length > maxImages) {
      return {
        body, action: 'reject',
        rejected: reject(400, `图片数量 ${parts.length} 超过上限 ${maxImages}`, 'image_compress_count'),
      };
    }

    const dropped = new Set();
    let bytes = 0;
    let detailApplied = false;
    for (const part of parts) {
      const view = imageView(part);
      if (!view) continue;
      if (isInlineImage(view.value)) {
        bytes = base64Bytes(view.value);
        if (bytes > maxBytes) {
          if (oversize === 'reject') {
            return {
              body, action: 'reject',
              rejected: reject(413,
                `内联图片 ${bytes} 字节超过上限 ${maxBytes} 字节（Workers 版本不做转码，请客户端压缩后重试）`,
                'image_compress_oversize'),
            };
          }
          dropped.add(part.holder);
          continue;
        }
      }
      if (detail && view.kind !== 'gemini') {
        view.container.detail = detail;
        detailApplied = true;
      }
    }

    // `strip`: drop only the offending image parts, keep every other content part.
    // `dropped` holds the content-array element, so removal is a filter of the
    // enclosing array, not a scan of the dropped node's own children.
    let stripped = 0;
    if (dropped.size) {
      const walk = (node, depth = 0) => {
        if (depth > 8 || !node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          for (let i = node.length - 1; i >= 0; i--) {
            if (dropped.has(node[i])) {
              node.splice(i, 1);
              stripped++;
            } else {
              walk(node[i], depth + 1);
            }
          }
          return;
        }
        for (const value of Object.values(node)) walk(value, depth + 1);
      };
      walk(body);
    }

    const params = isObj(config.params) ? config.params : {};
    let paramApplied = 0;
    for (const [key, value] of Object.entries(params)) {
      if (!(key in body)) { body[key] = value; paramApplied++; }
    }

    const changed = stripped > 0 || detailApplied || paramApplied > 0;
    return {
      body,
      action: stripped ? 'image_stripped' : changed ? 'image_policy' : 'continue',
      changed,
      notes: {
        images: parts.length,
        ...(bytes ? { bytes } : {}),
        ...(stripped ? { stripped } : {}),
        ...(detailApplied ? { detail } : {}),
        ...(paramApplied ? { params: paramApplied } : {}),
        transcode: false,
      },
    };
  },
});

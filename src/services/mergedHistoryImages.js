// 按需预览合并历史中的图片并限制读取大小
"use strict";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const VP8_SIGNATURE = Buffer.from([0x9d, 0x01, 0x2a]);
const JPEG_FRAME_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

// 从已经通过公开性检查的消息中提取内嵌图片，保留原始顺序供预览定位。
function imageCandidates(record, harness) {
  const found = [];

  // 只有原生二进制字段允许裸 Base64，普通 URL 字段仅接受图片数据 URI。
  function add(value, raw = false) {
    if (typeof value === "string" && (raw || /^data:image\//i.test(value))) {
      found.push(value);
    }
  }

  // 读取消息与工具结果共用的图片块。
  function block(item) {
    if (["input_image", "output_image", "image"].includes(item?.type)) {
      add(item.image_url?.url || item.image_url || item.url);
      add(item.data || (item.source?.type === "base64" && item.source.data), true);
    }
  }

  if (harness === "claude") {
    const blocks = record.message?.content;
    if (Array.isArray(blocks)) {
      for (const item of blocks) {
        block(item);
        if (item?.type === "tool_result" && record.type === "user" && Array.isArray(item.content)) {
          item.content.forEach(block);
        }
      }
    }
  } else if (harness === "antigravity") {
    if (record.type === "USER_INPUT" && Array.isArray(record.media)) {
      for (const item of record.media) {
        if (typeof item === "string") {
          add(item);
        } else {
          add(item?.url || item?.uri || item?.data_url);
          if (/^image\//i.test(item?.mimeType || item?.mime_type || "")) add(item.data, true);
        }
      }
    }
  } else {
    const payload = record.payload;
    if (payload.type === "message" && Array.isArray(payload.content)) payload.content.forEach(block);
    if (payload.type === "user_message" && Array.isArray(payload.images)) {
      for (const item of payload.images) {
        if (typeof item === "string") add(item);
        else block(item);
      }
    }
    if (payload.type === "image_generation_call") add(payload.result, true);
    if (["function_call_output", "custom_tool_call_output"].includes(payload.type) && Array.isArray(payload.output)) {
      payload.output.forEach(block);
    }
  }
  return found;
}

// 按 WebP 首个数据块的编码方式读取尺寸，VP8X 和 VP8L 保存的是宽高减一。
function webpDimensions(buffer) {
  const format = buffer.toString("ascii", 12, 16);
  if (format === "VP8X") {
    return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  }
  const dimensionMask = 0x3fff;
  if (format === "VP8 " && buffer.subarray(23, 26).equals(VP8_SIGNATURE)) {
    return {
      width: buffer.readUInt16LE(26) & dimensionMask,
      height: buffer.readUInt16LE(28) & dimensionMask,
    };
  }
  if (format === "VP8L" && buffer[20] === 0x2f) {
    const packedDimensions = buffer.readUInt32LE(21);
    return {
      width: 1 + (packedDimensions & dimensionMask),
      height: 1 + ((packedDimensions >>> 14) & dimensionMask),
    };
  }
  return {};
}

// 逐段跳过 JPEG 元数据，在首个支持的帧头读取尺寸。
function jpegDimensions(buffer) {
  let offset = 2;
  while (offset + 8 < buffer.length && buffer[offset] === 0xff) {
    offset++;
    const marker = buffer[offset];
    if (marker === 0xff) continue;
    if (marker === 0xd9 || marker === 0xda) break;

    const segmentLength = buffer.readUInt16BE(offset + 1);
    if (segmentLength < 2 || offset + 1 + segmentLength > buffer.length) break;
    if (JPEG_FRAME_MARKERS.has(marker) && segmentLength >= 8) {
      return { height: buffer.readUInt16BE(offset + 4), width: buffer.readUInt16BE(offset + 6) };
    }
    offset += segmentLength + 1;
  }
  return {};
}

// 根据文件签名和格式头读取实际 MIME 类型及宽高。
function imageHeader(buffer) {
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_SIGNATURE) &&
      buffer.toString("ascii", 12, 16) === "IHDR") {
    return { mime: "image/png", width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length >= 10 && ["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6))) {
    return { mime: "image/gif", width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }
  if (buffer.length >= 30 && buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP") {
    return { mime: "image/webp", ...webpDimensions(buffer) };
  }
  if (buffer.length >= 11 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    return { mime: "image/jpeg", ...jpegDimensions(buffer) };
  }
  return {};
}

// 校验编码、文件大小及像素数量，生成 Webview 可安全加载的图片数据 URI。
function inspectImage(value) {
  const isDataUri = value.startsWith("data:");
  const comma = isDataUri ? value.indexOf(",") : -1;
  if (isDataUri && (comma < 0 || !/^data:image\/[a-z0-9.+-]+;base64$/i.test(value.slice(0, comma)))) {
    return { error: "Unsupported image encoding." };
  }

  const encoded = value.slice(comma + 1);
  if (encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) {
    return { error: "Preview exceeds the 8 MiB limit. Open the image in the original thread." };
  }
  if (!encoded || encoded.length % 4 === 1 || !/^[a-z0-9+/]+={0,2}$/i.test(encoded)) {
    return { error: "Embedded image data is incomplete." };
  }

  const buffer = Buffer.from(encoded, "base64");
  if (buffer.length > MAX_IMAGE_BYTES) return { error: "Preview exceeds the 8 MiB limit." };
  const { mime, width, height } = imageHeader(buffer);
  if (!mime || !width || !height) {
    return { error: "Preview unavailable. Expected a valid PNG, JPEG, GIF or WebP image." };
  }
  if (width * height > 32000000) {
    return { error: "Preview exceeds the 32 megapixel limit. Open the image in the original thread." };
  }
  return { url: "data:" + mime + ";base64," + buffer.toString("base64") };
}

module.exports = { imageCandidates, inspectImage };

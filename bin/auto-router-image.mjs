/**
 * auto-router-image：请求体图片出本机前的确定性压缩守卫。
 *
 * 背景：家宽上行实测只有 ~1Mbps（100~125 KB/s）。OpenViking 等客户端会把原始 PNG
 * 直接 base64 塞进 image_url 转发，单张 3MB 的截图变成 4MB 文本，一个 VLM 调用要传
 * 30~40 秒；DSH 会话里历史图片每轮重传，带图的请求动辄几 MB。这里在 auto-router 转发前
 * 按总预算把超限图片重编码（JPEG/WebP，最多 2048 长边 / 2048² 像素），同图同参数结果
 * 确定且进程内缓存，保持上游 prompt cache 稳定。DSH 自己已有更紧的图片预算，通常不会
 * 触发这里的压缩；OpenViking 不压缩原图，这里的守卫是它主要的省流量手段。
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,/i
const SHARP_DEFAULT_PATH = '/mnt/Storage/projects/MyAI/deepseek-harness/node_modules/sharp'

/** 默认预算：1.5 MiB base64 ≈ 12 秒上传（按 100 KB/s 上行）。 */
export const DEFAULT_IMAGE_SHRINK = {
  maxTotalBase64Bytes: 1536 * 1024,
  maxDimension: 2048,
  maxPixels: 2048 * 2048,
  maxInputPixels: 25_000_000,
  qualities: [85, 75, 60],
  minDimension: 256,
  minTargetBytes: 8 * 1024,
  cacheEntries: 64,
}

const SHARE_VERSION = 'ar-image-v1'

function parseDataUrl(url) {
  if (typeof url !== 'string') return null
  const m = DATA_URL_RE.exec(url)
  if (!m) return null
  const base64 = url.slice(m[0].length)
  if (!base64) return null
  return { mediaType: m[1].toLowerCase(), base64 }
}

/** 找出消息里所有内联 base64 图片槽位（OpenAI image_url 与 Anthropic image/base64 两种形状）。 */
function collectSlots(body) {
  const slots = []
  const messages = body?.messages
  if (!Array.isArray(messages)) return slots
  for (const message of messages) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'image_url') {
        const iu = part.image_url
        if (typeof iu === 'string') {
          const parsed = parseDataUrl(iu)
          if (parsed) {
            slots.push({
              parsed,
              originalLength: iu.length,
              set: (mediaType, base64) => { part.image_url = 'data:' + mediaType + ';base64,' + base64 },
            })
          }
        } else if (iu && typeof iu === 'object' && typeof iu.url === 'string') {
          const parsed = parseDataUrl(iu.url)
          if (parsed) {
            slots.push({
              parsed,
              originalLength: iu.url.length,
              set: (mediaType, base64) => { iu.url = 'data:' + mediaType + ';base64,' + base64 },
            })
          }
        }
      } else if (part.type === 'image' && part.source && part.source.type === 'base64' && typeof part.source.data === 'string') {
        const mediaType = typeof part.source.media_type === 'string' ? part.source.media_type.toLowerCase() : 'image/png'
        slots.push({
          parsed: { mediaType, base64: part.source.data },
          originalLength: part.source.data.length,
          set: (mt, base64) => { part.source.media_type = mt; part.source.data = base64 },
        })
      }
    }
  }
  return slots
}

/** 只读统计：请求里内联图片张数与 base64 字符总数。 */
export function imagePayloadStats(body) {
  const slots = collectSlots(body)
  let base64Bytes = 0
  for (const slot of slots) base64Bytes += slot.parsed.base64.length
  return { count: slots.length, base64Bytes }
}

export function loadSharp(sharpPath) {
  const candidates = [sharpPath, process.env.AUTO_ROUTER_SHARP_PATH, SHARP_DEFAULT_PATH]
    .filter((x) => typeof x === 'string' && x)
  const errors = []
  for (const candidate of candidates) {
    try {
      const base = candidate.endsWith('package.json') ? candidate : join(candidate, 'package.json')
      if (!existsSync(base)) { errors.push(candidate + ': not found'); continue }
      const sharp = createRequire(base)('sharp')
      if (typeof sharp === 'function') return { sharp, source: candidate, errors: [] }
      errors.push(candidate + ': sharp is not a function')
    } catch (err) {
      errors.push(candidate + ': ' + (err?.message ?? err))
    }
  }
  return { sharp: null, source: null, errors }
}

function fitInside(width, height, maxDimension, maxPixels) {
  const scale = Math.min(1, maxDimension / Math.max(width, height), Math.sqrt(maxPixels / (width * height)))
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  }
}

async function encodeWithinLimit(sharp, raw, meta, targetBytes, options) {
  const hasAlpha = meta.hasAlpha === true
  const mediaType = hasAlpha ? 'image/webp' : 'image/jpeg'
  const start = fitInside(meta.width, meta.height, options.maxDimension, options.maxPixels)
  let edge = Math.max(start.width, start.height)
  let dims = start
  let best = null
  for (let level = 0; level < 8; level++) {
    for (const quality of options.qualities) {
      let pipeline = sharp(raw, { failOn: 'none', limitInputPixels: options.maxInputPixels })
        .rotate()
        .toColourspace('srgb')
        .resize({ width: dims.width, height: dims.height, fit: 'inside', withoutEnlargement: true })
      pipeline = mediaType === 'image/webp' ? pipeline.webp({ quality, effort: 0 }) : pipeline.jpeg({ quality })
      const { data, info } = await pipeline.toBuffer({ resolveWithObject: true })
      if (!best || data.length < best.data.length) best = { data, width: info.width, height: info.height }
      if (data.length <= targetBytes) return { data, width: info.width, height: info.height, mediaType }
    }
    if (edge <= options.minDimension) break
    const shrink = Math.max(1.15, Math.min(2, Math.sqrt(best.data.length / Math.max(1, targetBytes))))
    const nextEdge = Math.max(options.minDimension, Math.floor(edge / shrink))
    if (nextEdge >= edge) break
    edge = nextEdge
    const scale = Math.min(1, edge / Math.max(meta.width, meta.height))
    dims = fitInside(Math.max(1, Math.floor(meta.width * scale)), Math.max(1, Math.floor(meta.height * scale)), options.maxDimension, options.maxPixels)
    if (dims.width === best.width && dims.height === best.height) break
  }
  return { data: best.data, width: best.width, height: best.height, mediaType }
}

export function createImageShrinker(options = {}, hooks = {}) {
  const resolved = { ...DEFAULT_IMAGE_SHRINK, ...options }
  const log = hooks.log ?? (() => {})
  const loaded = hooks.sharp
    ? { sharp: hooks.sharp, source: 'injected', errors: [] }
    : loadSharp(options.sharpPath)
  const sharp = loaded.sharp
  if (!sharp) log('image-shrink unavailable: sharp not found (' + loaded.errors.join('; ').slice(0, 300) + ')')
  const cache = new Map()
  let cacheUses = 0
  const getCached = (key) => {
    const value = cache.get(key)
    if (value === undefined) return undefined
    cache.delete(key)
    cache.set(key, value)
    return value
  }
  const setCached = (key, value) => {
    cache.set(key, value)
    while (cache.size > resolved.cacheEntries) cache.delete(cache.keys().next().value)
  }

  async function shrink(body) {
    const slots = collectSlots(body)
    let before = 0
    for (const slot of slots) before += slot.parsed.base64.length
    if (!slots.length) return { count: 0, beforeBase64Bytes: 0, afterBase64Bytes: 0, replaced: 0, skipped: 0, cached: 0, ms: 0 }
    if (before <= resolved.maxTotalBase64Bytes) {
      return { count: slots.length, beforeBase64Bytes: before, afterBase64Bytes: before, replaced: 0, skipped: 0, cached: 0, ms: 0 }
    }
    if (!sharp) {
      return { count: slots.length, beforeBase64Bytes: before, afterBase64Bytes: before, replaced: 0, skipped: slots.length, cached: 0, ms: 0 }
    }
    const started = Date.now()
    const shareBase64 = Math.floor(resolved.maxTotalBase64Bytes / slots.length / 4) * 4
    const targetBytes = Math.max(resolved.minTargetBytes, Math.floor(shareBase64 / 4) * 3)
    let after = before
    let replaced = 0
    let skipped = 0
    let cached = 0
    for (const slot of slots) {
      const originalB64 = slot.parsed.base64
      if (originalB64.length <= shareBase64) continue
      try {
        const hash = createHash('sha256')
          .update(originalB64)
          .update('|' + SHARE_VERSION + '|' + targetBytes + '|' + resolved.maxDimension + '|' + resolved.maxPixels + '|' + resolved.qualities.join(','))
          .digest('hex')
        let encoded = getCached(hash)
        if (encoded) {
          cached++
        } else {
          const raw = Buffer.from(originalB64, 'base64')
          const meta = await sharp(raw, { failOn: 'none', limitInputPixels: resolved.maxInputPixels }).metadata()
          if (!meta.width || !meta.height) throw new Error('no image dimensions')
          const out = await encodeWithinLimit(sharp, raw, meta, targetBytes, resolved)
          encoded = {
            mediaType: out.mediaType,
            base64: out.data.toString('base64'),
            width: out.width,
            height: out.height,
            bytes: out.data.length,
          }
          setCached(hash, encoded)
        }
        if (encoded.base64.length >= originalB64.length) { skipped++; continue }
        slot.set(encoded.mediaType, encoded.base64)
        after += encoded.base64.length - originalB64.length
        replaced++
      } catch (err) {
        skipped++
        log('image-shrink skip one image: ' + String(err?.message ?? err).slice(0, 160))
      }
    }
    return { count: slots.length, beforeBase64Bytes: before, afterBase64Bytes: after, replaced, skipped, cached, ms: Date.now() - started, budgetBytes: resolved.maxTotalBase64Bytes }
  }

  return {
    shrink,
    stats: imagePayloadStats,
    budgetBase64Bytes: resolved.maxTotalBase64Bytes,
    available: Boolean(sharp),
    sharpSource: loaded.source,
  }
}

/** 自检：统计正确；超预算时确定性压缩到预算内；预算内不碰原图。 */
export async function selftestImageShrink(assert, sharpPath) {
  const tiny = {
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'hello' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBBB' } },
      ],
    }],
  }
  const stats = imagePayloadStats(tiny)
  assert(stats.count === 2 && stats.base64Bytes === 8, 'imagePayloadStats 统计 OpenAI/Anthropic 图片槽位')
  const noopShrinker = createImageShrinker({ maxTotalBase64Bytes: 1024 }, { sharp: async () => { throw new Error('must not encode') }, log: () => {} })
  const noop = await noopShrinker.shrink(tiny)
  assert(noop.replaced === 0 && noop.beforeBase64Bytes === 8 && tiny.messages[0].content[1].image_url.url === 'data:image/png;base64,AAAA', '预算内图片原样不动')
  const loaded = loadSharp(sharpPath)
  if (!loaded.sharp) {
    console.log('skip image-shrink encode selftest (sharp unavailable)')
    return
  }
  const sharp = loaded.sharp
  let seed = 123456789
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed & 0xff }
  const raw = Buffer.alloc(1600 * 1200 * 3)
  for (let i = 0; i < raw.length; i++) raw[i] = rand()
  const png = await sharp(raw, { raw: { width: 1600, height: 1200, channels: 3 } }).png().toBuffer()
  const url = 'data:image/png;base64,' + png.toString('base64')
  const body = { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] }
  const shrunk = await createImageShrinker({ maxTotalBase64Bytes: 200 * 1024, maxDimension: 1024, maxPixels: 1024 * 1024 }, { log: () => {} }).shrink(body)
  const out = imagePayloadStats(body)
  assert(shrunk.replaced === 1 && out.count === 1, '超预算图片被重编码')
  assert(out.base64Bytes <= 200 * 1024, '重编码后 base64 总量落在预算内（' + out.base64Bytes + ' ≤ ' + 200 * 1024 + '）')
  assert(body.messages[0].content[0].image_url.url.startsWith('data:image/jpeg;base64,'), '重编码输出为 JPEG data URL')
  const body2 = { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] }
  await createImageShrinker({ maxTotalBase64Bytes: 200 * 1024, maxDimension: 1024, maxPixels: 1024 * 1024 }, { log: () => {} }).shrink(body2)
  assert(body2.messages[0].content[0].image_url.url === body.messages[0].content[0].image_url.url, '同图同参数重编码结果确定一致')
}

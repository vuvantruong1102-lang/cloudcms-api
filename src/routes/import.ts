import { Hono } from 'hono';
import { z } from 'zod';
import { unzipSync, strFromU8 } from 'fflate';
import type { AppEnv } from '../types';
import { requireAuth } from '../middleware/auth';
import { generateId, slugify, now, countWords, readingTimeMinutes } from '../lib/utils';
import { analyzeSeo } from '../lib/seo';

const app = new Hono<AppEnv>();
app.use('*', requireAuth);

// ============================================================
// Schema của article.json trong gói ChatGPT
// (xem docs/ARTICLE_PACKAGE.md để biết đặc tả đầy đủ)
// ============================================================
const imageMetaSchema = z.object({
  file: z.string(),                 // tên file trong images/ hoặc cover, vd "01-phap.webp"
  alt: z.string().optional().nullable(),
  caption: z.string().optional().nullable(),
});

const articleJsonSchema = z.object({
  // Nội dung chính
  title: z.string().min(1).max(255),
  slug: z.string().optional().nullable(),
  excerpt: z.string().optional().nullable(),      // mô tả ngắn / lead
  bodyHtml: z.string().optional().nullable(),     // HTML thân bài (nếu không có content.html)

  // SEO
  metaTitle: z.string().optional().nullable(),
  metaDescription: z.string().max(320).optional().nullable(),
  metaKeywords: z.string().optional().nullable(),
  focusKeyword: z.string().optional().nullable(),
  canonicalUrl: z.string().optional().nullable(),

  // Open Graph
  ogTitle: z.string().optional().nullable(),
  ogDescription: z.string().optional().nullable(),
  ogType: z.string().optional().nullable(),
  twitterCard: z.string().optional().nullable(),

  // Schema.org
  schemaType: z.string().optional().nullable(),
  schemaJson: z.any().optional().nullable(),       // object hoặc string JSON-LD

  // Phân loại
  category: z.string().optional().nullable(),      // tên danh mục (sẽ tự tạo nếu chưa có)
  categorySlug: z.string().optional().nullable(),
  tags: z.array(z.string()).optional().nullable(), // tên tags (tự tạo nếu chưa có)

  // Ảnh
  coverImage: z.string().optional().nullable(),    // tên file ảnh bìa (vd "cover.webp")
  coverImageAlt: z.string().optional().nullable(),
  images: z.array(imageMetaSchema).optional().nullable(), // metadata cho ảnh nội dung

  // FAQ (tùy chọn, để sinh schema.org FAQPage)
  faq: z.array(z.object({
    question: z.string(),
    answer: z.string(),
  })).optional().nullable(),
}).passthrough();

type ArticleJson = z.infer<typeof articleJsonSchema>;

const ALLOWED_IMAGE_EXT: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', svg: 'image/svg+xml',
};
const MAX_IMAGE_SIZE = 10 * 1024 * 1024;   // 10 MB / ảnh
const MAX_ZIP_SIZE = 40 * 1024 * 1024;     // 40 MB / gói

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

/** Kiểm tra value từ formData có phải là file upload (Blob/File) hay không. */
function isUploadedFile(v: unknown): v is File {
  return !!v && typeof v === 'object'
    && typeof (v as any).arrayBuffer === 'function'
    && typeof (v as any).size === 'number';
}

/** Chuẩn hóa tên file để so khớp: bỏ thư mục, lowercase. */
function baseName(path: string): string {
  const parts = path.split('/');
  return (parts[parts.length - 1] ?? path).toLowerCase();
}

/** Tìm 1 entry trong zip theo tên file (bỏ qua thư mục, không phân biệt hoa thường). */
function findEntry(files: Record<string, Uint8Array>, name: string): Uint8Array | null {
  const target = name.toLowerCase();
  for (const [path, data] of Object.entries(files)) {
    if (baseName(path) === target) return data;
  }
  return null;
}

/** SHA-256 hex của một chuỗi. */
async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Slug unique cho posts. */
async function ensureUniqueSlug(db: D1Database, baseSlug: string): Promise<string> {
  let slug = baseSlug || 'bai-viet';
  let suffix = 1;
  while (true) {
    const existing = await db.prepare('SELECT id FROM posts WHERE slug = ?').bind(slug).first();
    if (!existing) return slug;
    suffix++;
    slug = `${baseSlug}-${suffix}`;
  }
}

/** Lấy hoặc tạo category theo tên; trả về id hoặc null. */
async function resolveCategory(
  db: D1Database,
  name?: string | null,
  slugHint?: string | null
): Promise<string | null> {
  if (!name?.trim()) return null;
  const slug = (slugHint?.trim() || slugify(name)) || slugify(name);

  const existing = await db
    .prepare('SELECT id FROM categories WHERE slug = ? OR name = ? LIMIT 1')
    .bind(slug, name.trim())
    .first<{ id: string }>();
  if (existing) return existing.id;

  const id = generateId('cat');
  try {
    await db
      .prepare('INSERT INTO categories (id, slug, name, created_at) VALUES (?, ?, ?, ?)')
      .bind(id, slug, name.trim(), now())
      .run();
    return id;
  } catch (e: any) {
    // Trùng slug do race -> đọc lại
    const again = await db.prepare('SELECT id FROM categories WHERE slug = ?').bind(slug).first<{ id: string }>();
    return again?.id ?? null;
  }
}

/** Lấy hoặc tạo tags theo tên; trả về mảng id. */
async function resolveTags(db: D1Database, names?: string[] | null): Promise<string[]> {
  if (!names?.length) return [];
  const ids: string[] = [];
  for (const raw of names) {
    const name = raw?.trim();
    if (!name) continue;
    const slug = slugify(name);
    if (!slug) continue;

    const existing = await db
      .prepare('SELECT id FROM tags WHERE slug = ? LIMIT 1')
      .bind(slug)
      .first<{ id: string }>();
    if (existing) { ids.push(existing.id); continue; }

    const id = generateId('tag');
    try {
      await db
        .prepare('INSERT INTO tags (id, slug, name, created_at) VALUES (?, ?, ?, ?)')
        .bind(id, slug, name, now())
        .run();
      ids.push(id);
    } catch {
      const again = await db.prepare('SELECT id FROM tags WHERE slug = ?').bind(slug).first<{ id: string }>();
      if (again?.id) ids.push(again.id);
    }
  }
  return ids;
}

/**
 * Đẩy 1 ảnh (Uint8Array) lên R2, lưu media record, trả về { id, url }.
 */
async function uploadImageToR2(
  c: any,
  bytes: Uint8Array,
  fileName: string,
  alt: string | null,
  caption: string | null
): Promise<{ id: string; url: string } | null> {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const mime = ALLOWED_IMAGE_EXT[ext];
  if (!mime) return null;                       // bỏ qua file không phải ảnh hợp lệ
  if (bytes.byteLength > MAX_IMAGE_SIZE) return null;

  const user = c.get('user');
  const id = generateId('med');
  const safeName = slugify(fileName.replace(/\.[^.]+$/, '')) || 'image';
  const d = new Date();
  const r2Key = `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${id}-${safeName}.${ext}`;

  await c.env.MEDIA.put(r2Key, bytes, {
    httpMetadata: { contentType: mime },
    customMetadata: { uploadedBy: user.id, originalName: fileName, source: 'import' },
  });

  const url = `${c.env.R2_PUBLIC_URL}/${r2Key}`;

  await c.env.DB.prepare(
    `INSERT INTO media (id, r2_key, filename, mime_type, size_bytes, width, height, alt_text, caption, url, folder_id, uploaded_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, r2Key, fileName, mime, bytes.byteLength, null, null, alt, caption, url, null, user.id, now())
    .run();

  return { id, url };
}

/**
 * Rewrite tất cả <img src="..."> trong HTML:
 * - Nếu src là tên file tương đối (vd "images/01.webp", "01.webp", "./01.webp")
 *   và khớp với map ảnh đã upload -> thay bằng URL R2.
 * - Nếu src là data: URI base64 -> để nguyên (không xử lý ở bản này).
 * - Nếu src là URL http(s) ngoài -> để nguyên.
 * Đồng thời bổ sung alt nếu <img> chưa có mà metadata có.
 */
function rewriteHtmlImages(html: string, urlMap: Map<string, { url: string; alt: string | null }>): string {
  return html.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcMatch = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    if (!srcMatch || !srcMatch[1]) return tag;
    const rawSrc = srcMatch[1];
    if (/^(https?:|data:)/i.test(rawSrc)) return tag; // URL ngoài hoặc data URI -> giữ nguyên

    const key = baseName(rawSrc);
    const mapped = urlMap.get(key);
    if (!mapped) return tag; // không tìm thấy ảnh tương ứng trong gói -> giữ nguyên

    let out = tag.replace(/\bsrc\s*=\s*["'][^"']+["']/i, `src="${mapped.url}"`);
    // Thêm alt nếu thiếu và có metadata
    if (mapped.alt && !/\balt\s*=/.test(out)) {
      out = out.replace(/<img\b/i, `<img alt="${mapped.alt.replace(/"/g, '&quot;')}"`);
    }
    return out;
  });
}

/** Sinh JSON-LD FAQPage từ mảng faq. */
function buildFaqSchema(faq: { question: string; answer: string }[]): any {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faq.map((f) => ({
      '@type': 'Question',
      name: f.question,
      acceptedAnswer: { '@type': 'Answer', text: f.answer },
    })),
  };
}

// ------------------------------------------------------------
// POST /api/import/article  — import 1 gói ZIP
// ------------------------------------------------------------
app.post('/article', async (c) => {
  const user = c.get('user');

  // 1) Đọc file ZIP từ multipart
  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ error: 'Request không hợp lệ (cần multipart/form-data)' }, 400);
  }
  const file = formData.get('file');
  const statusOverride = (formData.get('status') as string | null) || 'draft';
  const force = (formData.get('force') as string | null) === '1'; // bỏ qua kiểm tra trùng

  if (!isUploadedFile(file)) {
    return c.json({ error: 'Thiếu file gói import (field "file")' }, 400);
  }
  if (file.size > MAX_ZIP_SIZE) {
    return c.json({ error: `Gói quá lớn (tối đa ${MAX_ZIP_SIZE / 1024 / 1024}MB)` }, 400);
  }

  // 2) Giải nén
  let files: Record<string, Uint8Array>;
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    files = unzipSync(buf);
  } catch (e: any) {
    return c.json({ error: 'Không giải nén được file ZIP: ' + (e?.message || e) }, 400);
  }

  // 3) Đọc article.json
  const articleRaw = findEntry(files, 'article.json');
  if (!articleRaw) {
    return c.json({ error: 'Gói thiếu article.json' }, 400);
  }
  let article: ArticleJson;
  try {
    const parsed = JSON.parse(strFromU8(articleRaw));
    article = articleJsonSchema.parse(parsed);
  } catch (e: any) {
    return c.json({ error: 'article.json không hợp lệ: ' + (e?.message || e) }, 400);
  }

  // 4) Lấy thân bài: ưu tiên content.html, fallback article.bodyHtml
  let bodyHtml = '';
  const contentEntry = findEntry(files, 'content.html');
  if (contentEntry) {
    bodyHtml = strFromU8(contentEntry);
  } else if (article.bodyHtml) {
    bodyHtml = article.bodyHtml;
  } else {
    return c.json({ error: 'Gói thiếu nội dung bài (content.html hoặc article.json.bodyHtml)' }, 400);
  }

  // 5) Chống import trùng (theo hash content.html)
  const contentHash = await sha256Hex(bodyHtml + '|' + article.title);
  if (!force) {
    const dup = await c.env.DB
      .prepare('SELECT post_id, slug FROM import_logs WHERE content_hash = ? AND status = ? ORDER BY created_at DESC LIMIT 1')
      .bind(contentHash, 'success')
      .first<{ post_id: string; slug: string }>();
    if (dup) {
      return c.json({
        error: 'duplicate',
        message: 'Bài này có vẻ đã được import trước đó.',
        existing: { post_id: dup.post_id, slug: dup.slug },
      }, 409);
    }
  }

  // 6) Upload ảnh lên R2 + xây map "tên file -> URL R2"
  const urlMap = new Map<string, { url: string; alt: string | null }>();
  const imageMetaByFile = new Map<string, { alt: string | null; caption: string | null }>();
  for (const im of article.images ?? []) {
    imageMetaByFile.set(baseName(im.file), { alt: im.alt ?? null, caption: im.caption ?? null });
  }

  let imageCount = 0;
  let featuredImageId: string | null = null;
  let featuredImageUrl: string | null = null;

  // 6a) Upload mọi file trong thư mục images/ (và cả cover)
  for (const [path, bytes] of Object.entries(files)) {
    const bn = baseName(path);
    const ext = (bn.split('.').pop() || '').toLowerCase();
    if (!ALLOWED_IMAGE_EXT[ext]) continue;       // chỉ xử lý ảnh
    if (bn === 'article.json' || bn === 'sources.json' || bn === 'content.html') continue;
    // Chỉ lấy ảnh trong images/ hoặc cover.* ở gốc (tránh ảnh rác)
    const inImages = path.toLowerCase().includes('images/');
    const isCover = !!article.coverImage && bn === baseName(article.coverImage);
    const isCoverGuess = !article.coverImage && (bn.startsWith('cover') || bn.includes('anh-chinh') || bn.includes('1200x630'));
    if (!inImages && !isCover && !isCoverGuess) continue;

    const meta = imageMetaByFile.get(bn);
    const uploaded = await uploadImageToR2(
      c, bytes, bn,
      meta?.alt ?? (isCover || isCoverGuess ? (article.coverImageAlt ?? null) : null),
      meta?.caption ?? null
    );
    if (!uploaded) continue;
    imageCount++;
    urlMap.set(bn, { url: uploaded.url, alt: meta?.alt ?? (isCover ? article.coverImageAlt ?? null : null) });

    if ((isCover || isCoverGuess) && !featuredImageId) {
      featuredImageId = uploaded.id;
      featuredImageUrl = uploaded.url;
    }
  }

  // 7) Rewrite URL ảnh trong HTML
  const finalHtml = rewriteHtmlImages(bodyHtml, urlMap);

  // 8) Resolve category & tags (tự tạo nếu thiếu)
  const categoryId = await resolveCategory(c.env.DB, article.category, article.categorySlug);
  const tagIds = await resolveTags(c.env.DB, article.tags);

  // 9) Chuẩn bị các trường post
  const baseSlug = (article.slug?.trim() && slugify(article.slug)) || slugify(article.title);
  const slug = await ensureUniqueSlug(c.env.DB, baseSlug);
  const id = generateId('post');
  const ts = now();
  const wordCount = countWords(finalHtml);
  const reading = readingTimeMinutes(wordCount);

  const metaDescription = article.metaDescription ?? article.excerpt ?? null;
  const ogImageUrl = featuredImageUrl ?? null;

  // schema_json: ưu tiên schemaJson user cấp; nếu không có mà có faq -> sinh FAQPage
  let schemaJsonStr: string | null = null;
  if (article.schemaJson) {
    schemaJsonStr = typeof article.schemaJson === 'string'
      ? article.schemaJson
      : JSON.stringify(article.schemaJson);
  } else if (article.faq?.length) {
    schemaJsonStr = JSON.stringify(buildFaqSchema(article.faq));
  }

  const seo = analyzeSeo({
    title: article.title,
    metaTitle: article.metaTitle,
    metaDescription,
    focusKeyword: article.focusKeyword,
    contentHtml: finalHtml,
    slug,
    ogImageUrl,
    featuredImageAlt: article.coverImageAlt,
  });

  const status = statusOverride === 'published' ? 'published' : 'draft';

  // 10) Tạo post
  await c.env.DB.prepare(
    `INSERT INTO posts (
      id, slug, title, excerpt, content_html, content_json,
      meta_title, meta_description, meta_keywords, focus_keyword, canonical_url,
      og_title, og_description, og_image_url, og_type, twitter_card,
      schema_type, schema_json, featured_image_id, featured_image_alt,
      status, published_at, scheduled_at, robots_index, robots_follow,
      author_id, category_id, word_count, reading_time, seo_score,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id, slug, article.title, article.excerpt ?? null,
      finalHtml, null,
      article.metaTitle ?? null, metaDescription,
      article.metaKeywords ?? null, article.focusKeyword ?? null,
      article.canonicalUrl || null,
      article.ogTitle ?? null, article.ogDescription ?? metaDescription,
      ogImageUrl, article.ogType ?? 'article',
      article.twitterCard ?? 'summary_large_image',
      article.schemaType ?? 'Article', schemaJsonStr,
      featuredImageId, article.coverImageAlt ?? null,
      status,
      status === 'published' ? ts : null,
      null, 1, 1,
      user.id, categoryId,
      wordCount, reading, seo.score,
      ts, ts
    )
    .run();

  // 11) Gắn tags
  if (tagIds.length) {
    const stmts = tagIds.map((tagId) =>
      c.env.DB.prepare('INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)').bind(id, tagId)
    );
    await c.env.DB.batch(stmts);
  }

  // 12) Ghi import_log
  await c.env.DB.prepare(
    `INSERT INTO import_logs (id, source, package_name, slug, post_id, status, message, image_count, content_hash, imported_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      generateId('imp'), 'chatgpt-zip', file.name, slug, id,
      'success', null, imageCount, contentHash, user.id, ts
    )
    .run();

  return c.json({
    ok: true,
    id,
    slug,
    status,
    seo_score: seo.score,
    word_count: wordCount,
    reading_time: reading,
    image_count: imageCount,
    featured_image_url: featuredImageUrl,
    category_id: categoryId,
    tag_count: tagIds.length,
  });
});

// ------------------------------------------------------------
// POST /api/import/preview — chỉ parse, không ghi DB (để xem trước)
// ------------------------------------------------------------
app.post('/preview', async (c) => {
  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ error: 'Request không hợp lệ' }, 400);
  }
  const file = formData.get('file');
  if (!isUploadedFile(file)) return c.json({ error: 'Thiếu file' }, 400);
  if (file.size > MAX_ZIP_SIZE) return c.json({ error: 'Gói quá lớn' }, 400);

  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(await file.arrayBuffer()));
  } catch (e: any) {
    return c.json({ error: 'Không giải nén được: ' + (e?.message || e) }, 400);
  }

  const articleRaw = findEntry(files, 'article.json');
  if (!articleRaw) return c.json({ error: 'Gói thiếu article.json' }, 400);

  let article: ArticleJson;
  try {
    article = articleJsonSchema.parse(JSON.parse(strFromU8(articleRaw)));
  } catch (e: any) {
    return c.json({ error: 'article.json không hợp lệ: ' + (e?.message || e) }, 400);
  }

  const hasContentHtml = !!findEntry(files, 'content.html');
  const imageFiles = Object.keys(files).filter((p) => {
    const ext = (baseName(p).split('.').pop() || '').toLowerCase();
    return ALLOWED_IMAGE_EXT[ext];
  }).map(baseName);

  // Kiểm tra trùng
  let duplicate = null;
  const contentEntry2 = findEntry(files, 'content.html');
  const bodyHtml = contentEntry2 ? strFromU8(contentEntry2) : (article.bodyHtml || '');
  if (bodyHtml) {
    const hash = await sha256Hex(bodyHtml + '|' + article.title);
    const dup = await c.env.DB
      .prepare('SELECT post_id, slug, created_at FROM import_logs WHERE content_hash = ? AND status = ? ORDER BY created_at DESC LIMIT 1')
      .bind(hash, 'success')
      .first<{ post_id: string; slug: string; created_at: number }>();
    if (dup) duplicate = dup;
  }

  return c.json({
    ok: true,
    title: article.title,
    slug: (article.slug?.trim() && slugify(article.slug)) || slugify(article.title),
    excerpt: article.excerpt ?? null,
    metaTitle: article.metaTitle ?? null,
    metaDescription: article.metaDescription ?? article.excerpt ?? null,
    focusKeyword: article.focusKeyword ?? null,
    category: article.category ?? null,
    tags: article.tags ?? [],
    coverImage: article.coverImage ?? null,
    hasContentHtml,
    imageCount: imageFiles.length,
    imageFiles,
    faqCount: article.faq?.length ?? 0,
    duplicate,
  });
});

// ------------------------------------------------------------
// GET /api/import/logs — lịch sử import
// ------------------------------------------------------------
app.get('/logs', async (c) => {
  const page = Math.max(1, parseInt(c.req.query('page') ?? '1'));
  const limit = Math.min(50, Math.max(1, parseInt(c.req.query('limit') ?? '20')));
  const offset = (page - 1) * limit;

  const rows = await c.env.DB.prepare(
    `SELECT l.*, u.name as imported_by_name
     FROM import_logs l
     LEFT JOIN users u ON u.id = l.imported_by
     ORDER BY l.created_at DESC
     LIMIT ? OFFSET ?`
  ).bind(limit, offset).all();

  const total = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM import_logs')
    .first<{ cnt: number }>();

  return c.json({ items: rows.results, total: total?.cnt ?? 0, page, limit });
});

export default app;

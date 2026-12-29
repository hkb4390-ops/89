const VIDYAKUL_ORIGIN = 'https://batkul.lovable.app';
const VIDYAKUL_CDS_BASE = `${VIDYAKUL_ORIGIN}/api/public/cds`;
const VIDYAKUL_AUTH_URL = `${VIDYAKUL_ORIGIN}/api/public/gb-auth`;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const jsonCache = new Map<string, { data: any; expiresAt: number }>();
const videoCache = new Map<string, any>();
const pdfCache = new Map<string, any>();
let cachedAuth: { token: string; expiresAt: number } | null = null;

function setBounded<T>(map: Map<string, T>, key: string, value: T, maxSize = 6000) {
  if (map.size > maxSize) {
    let removed = 0;
    for (const k of map.keys()) {
      map.delete(k);
      if (++removed >= 500) break;
    }
  }
  map.set(key, value);
}

async function getVidyakulAuthToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedAuth && cachedAuth.expiresAt > Date.now() + 30_000) {
    return cachedAuth.token;
  }
  const res = await fetch(VIDYAKUL_AUTH_URL, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`Vidyakul auth HTTP ${res.status}`);
  }
  const json: any = await res.json();
  const token = String(json?.token || '').trim();
  if (!token) {
    throw new Error('Vidyakul auth token missing');
  }
  const expiresAt = Number(json?.expires_at || 0) || Date.now() + 5 * 60_000;
  cachedAuth = { token, expiresAt };
  return token;
}

async function vidyakulFetchJson(relPath: string, ttlMs = 120000): Promise<any> {
  const cached = jsonCache.get(relPath);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getVidyakulAuthToken(attempt === 1);
    const res = await fetch(`${VIDYAKUL_CDS_BASE}${relPath}`, {
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'x-gb-token': token,
      },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 401 && attempt === 0) {
      cachedAuth = null;
      continue;
    }
    if (!res.ok) {
      throw new Error(`Vidyakul API HTTP ${res.status}`);
    }
    const text = await res.text();
    if (!text || text.trimStart().startsWith('<')) {
      throw new Error('Vidyakul API returned non-JSON response');
    }
    const data = JSON.parse(text);
    if (ttlMs > 0) {
      setBounded(jsonCache, relPath, { data, expiresAt: Date.now() + ttlMs }, 400);
    }
    return data;
  }

  throw new Error('Vidyakul API authorization failed');
}

function decodeMediaUrl(rawUrl: any): string {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (/\/api\/media-proxy\?/i.test(s) || s.includes('?u=')) {
    try {
      const parsed = new URL(s.startsWith('/') ? `${VIDYAKUL_ORIGIN}${s}` : s);
      const uParam = parsed.searchParams.get('u') || '';
      if (uParam) {
        if (/^https?:\/\//i.test(uParam)) return uParam;
        const padded = uParam.replace(/-/g, '+').replace(/_/g, '/');
        const decoded = Buffer.from(padded, 'base64').toString('utf8').trim();
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    } catch {
      // fall through
    }
  }
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  return '';
}

function extractYoutubeId(rawUrl: string): string {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  try {
    const parsed = new URL(s);
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com')
    ) {
      const m = s.match(/(?:v=|youtu\.be\/|embed\/|live\/|shorts\/)([A-Za-z0-9_-]{11})/);
      return m?.[1] || '';
    }
  } catch {
    // ignore
  }
  return '';
}

function formatDuration(raw: any): string {
  const sec = Number(raw);
  if (!Number.isFinite(sec) || sec <= 0) return String(raw || '').trim();
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function encodeVkChapterId(subjectId: string, chapterId: string): string {
  return `vk:${encodeURIComponent(subjectId)}::${encodeURIComponent(chapterId)}`;
}

function decodeVkChapterId(rawChapterId: string, fallbackSubjectId = ''): {
  subjectId: string;
  chapterId: string;
} {
  const clean = String(rawChapterId || '').replace(/^vk:/, '').trim();
  if (clean.includes('::')) {
    const idx = clean.indexOf('::');
    const rawSid = clean.slice(0, idx);
    const rawCid = clean.slice(idx + 2);
    try {
      return {
        subjectId: decodeURIComponent(rawSid),
        chapterId: decodeURIComponent(rawCid),
      };
    } catch {
      return { subjectId: rawSid, chapterId: rawCid };
    }
  }
  const cleanSub = String(fallbackSubjectId || '').replace(/^vk:/, '').trim();
  return {
    subjectId: cleanSub || clean,
    chapterId: clean || 'All Chapters',
  };
}

export async function getVidyakulBatches() {
  const json = await vidyakulFetchJson('/batches?all=1&v=3', 180000);
  const rawList = Array.isArray(json?.batches) ? json.batches : [];
  return rawList
    .filter((b: any) => b?.id)
    .map((b: any) => {
      const id = String(b.id).trim();
      const title = String(b.name || b.title || 'Vidyakul Batch').trim();
      const thumb = String(b.previewImage || b.thumbnail || b.image || '').trim();
      const price = Number(b.price ?? 0) || 0;
      return {
        id,
        name: title,
        title,
        description: String(b.language || b.by_name || 'State Board · Class 9th–12th').trim(),
        image: thumb,
        thumbnail: thumb,
        logo: thumb,
        price,
        offerPrice: price,
        mrp: price,
        discount: '0',
        validity: String(b.expiry_date || '1 Year').trim(),
        startDate: String(b.start_date || '').trim(),
        endDate: String(b.expiry_date || '').trim(),
        examName: String(b.by_name || 'Vidyakul').trim(),
        isFree: price === 0,
        isEnrolled: true,
        isUnlocked: true,
        folderWiseCourse: false,
      };
    });
}

export async function getVidyakulSubjects(batchId: string) {
  const json = await vidyakulFetchJson(
    `/subjects?batch_id=${encodeURIComponent(batchId)}`,
    120000
  );
  const rawSubjects = Array.isArray(json?.subjects) ? json.subjects : [];
  const subjects = rawSubjects
    .filter((s: any) => s?.subject_id || s?.id)
    .map((s: any) => {
      const sid = String(s.subject_id || s.id).trim();
      const name = String(s.subject_name || s.name || 'Subject').trim();
      return {
        id: `vk:${encodeURIComponent(sid)}`,
        title: name,
        name,
        image: String(s.image || '').trim(),
        parentId: '-1',
        isFolder: false,
        videosCount: Number(s.videos_count || 0) || 0,
        pdfsCount: Number(s.pdfs_count || 0) || 0,
      };
    });

  return {
    subjects,
    emptyReason:
      subjects.length === 0
        ? 'No subjects or classes have been uploaded to this Vidyakul batch yet.'
        : undefined,
  };
}

export async function getVidyakulChapters(batchId: string, subjectId: string) {
  let cleanSid = String(subjectId || '').replace(/^vk:/, '').trim();
  try {
    cleanSid = decodeURIComponent(cleanSid);
  } catch {
    // keep raw
  }
  const json = await vidyakulFetchJson(
    `/chapters?batch_id=${encodeURIComponent(batchId)}&subject_id=${encodeURIComponent(cleanSid)}`,
    120000
  );
  const rawChapters = Array.isArray(json?.chapters) ? json.chapters : [];
  const chapters = rawChapters
    .filter((c: any) => c?.chapter_id || c?.chapter_name)
    .map((c: any) => {
      const cid = String(c.chapter_id || c.chapter_name).trim();
      const name = String(c.chapter_name || cid).trim();
      return {
        id: encodeVkChapterId(cleanSid, cid),
        title: name,
        name,
        image: '',
        parentId: `vk:${encodeURIComponent(cleanSid)}`,
        videosCount: Number(c.videos || 0) || 0,
        pdfsCount: Number(c.notes || 0) || 0,
      };
    });

  if (chapters.length === 0) {
    chapters.push({
      id: encodeVkChapterId(cleanSid, 'All Chapters'),
      title: 'All Chapters',
      name: 'All Chapters',
      image: '',
      parentId: `vk:${encodeURIComponent(cleanSid)}`,
      videosCount: 0,
      pdfsCount: 0,
    });
  }
  return chapters;
}

export async function getVidyakulLectures(
  batchId: string,
  subjectIdParam: string,
  chapterIdParam: string,
  isAllowedMediaUrl: (u: string) => boolean
) {
  let fallbackSid = String(subjectIdParam || '').replace(/^vk:/, '').trim();
  try {
    fallbackSid = decodeURIComponent(fallbackSid);
  } catch {
    // keep raw
  }
  const { subjectId, chapterId } = decodeVkChapterId(chapterIdParam, fallbackSid);
  const encodedCh = encodeVkChapterId(subjectId, chapterId);

  const json = await vidyakulFetchJson(
    `/lectures?batch_id=${encodeURIComponent(batchId)}&subject_id=${encodeURIComponent(subjectId)}&chapter_id=${encodeURIComponent(chapterId)}`,
    120000
  );
  const rawItems = Array.isArray(json?.lectures) ? json.lectures : [];
  const lectures: any[] = [];
  const pdfs: any[] = [];
  const seenPdfUrls = new Set<string>();

  for (const item of rawItems) {
    const id = String(item?.lecture_id || item?.id || '').trim();
    if (!id) continue;
    const title = String(item?.lecture_title || item?.title || 'Class Lecture').trim();
    const date = String(item?.date_time || item?.date || '').trim();
    const duration = formatDuration(item?.duration);
    const thumbnail = String(item?.image || item?.thumbnail || '').trim();

    const itemPdfs = Array.isArray(item?.pdfs) ? item.pdfs : [];
    let firstPdfProxy = '';
    for (let j = 0; j < itemPdfs.length; j += 1) {
      const p = itemPdfs[j];
      const rawPdfUrl = decodeMediaUrl(p?.pdf_url || p?.url || '');
      if (!rawPdfUrl || !isAllowedMediaUrl(rawPdfUrl)) continue;
      const proxyUrl = `/api/disha/pdf-file?u=${encodeURIComponent(rawPdfUrl)}`;
      if (!firstPdfProxy) firstPdfProxy = proxyUrl;
      if (!seenPdfUrls.has(rawPdfUrl)) {
        seenPdfUrls.add(rawPdfUrl);
        const pdfId = String(p?.pdf_id || `${id}_pdf_${j}`).trim();
        const pdfObj = {
          id: pdfId,
          title: String(p?.pdf_title || p?.title || `${title} Notes`).trim(),
          date: String(p?.date || date).trim(),
          pdfUrl: proxyUrl,
          rawPdfUrl,
          pdfKey: '',
          encrypted: false,
          chapterId: encodedCh,
          resolvedBatchId: batchId,
          resolvedChapterId: encodedCh,
        };
        pdfs.push(pdfObj);
        setBounded(pdfCache, `${batchId}:${pdfId}`, pdfObj);
        setBounded(pdfCache, pdfId, pdfObj);
      }
    }

    const candidates = [
      item?.video_url,
      ...(Array.isArray(item?.video_urls) ? item.video_urls : []),
      item?.player_url,
    ]
      .map((u) => decodeMediaUrl(u))
      .filter((u) => Boolean(u && isAllowedMediaUrl(u)));

    const primaryUrl = candidates[0] || '';
    const ytId = extractYoutubeId(primaryUrl);
    if (!ytId && !primaryUrl) continue;

    const qualities = candidates.slice(1).map((u, idx) => ({
      quality: `Alt ${idx + 1}`,
      url: u,
    }));

    const lectureObj = {
      id,
      title,
      thumbnail: thumbnail || (ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : ''),
      duration,
      date,
      isLive: false,
      isLocked: false,
      hasPdf: Boolean(firstPdfProxy),
      pdfHref: firstPdfProxy || undefined,
      videoId: ytId || id,
      embedUrl: ytId
        ? `https://www.youtube.com/embed/${ytId}?autoplay=1&playsinline=1&rel=0`
        : '',
      streamUrl: ytId ? `https://www.youtube.com/watch?v=${ytId}` : primaryUrl,
      qualities,
      recordingType: ytId ? '0' : 'vidyakul',
      chapterId: encodedCh,
      resolvedBatchId: batchId,
      resolvedChapterId: encodedCh,
    };
    lectures.push(lectureObj);
    setBounded(videoCache, `${batchId}:${id}`, lectureObj);
    setBounded(videoCache, id, lectureObj);
  }

  return { lectures, pdfs, subFolders: [] as any[] };
}

export async function getVidyakulVideoById(
  batchId: string,
  lectureId: string,
  chapterId: string,
  isAllowedMediaUrl: (u: string) => boolean
) {
  let item = videoCache.get(`${batchId}:${lectureId}`) || videoCache.get(lectureId) || null;
  if (!item && batchId && chapterId) {
    await getVidyakulLectures(batchId, '', chapterId, isAllowedMediaUrl).catch(() => null);
    item = videoCache.get(`${batchId}:${lectureId}`) || videoCache.get(lectureId) || null;
  }
  return item;
}

export async function getVidyakulPdfById(
  batchId: string,
  lectureId: string,
  chapterId: string,
  isAllowedMediaUrl: (u: string) => boolean
) {
  let item = pdfCache.get(`${batchId}:${lectureId}`) || pdfCache.get(lectureId) || null;
  if (!item && batchId && chapterId) {
    await getVidyakulLectures(batchId, '', chapterId, isAllowedMediaUrl).catch(() => null);
    item = pdfCache.get(`${batchId}:${lectureId}`) || pdfCache.get(lectureId) || null;
  }
  return item;
}

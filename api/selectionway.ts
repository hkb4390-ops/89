const SELECTIONWAY_ORIGIN = 'https://gbstudyselectionway.pages.dev';
const SELECTIONWAY_API_BASE = `${SELECTIONWAY_ORIGIN}/api`;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const jsonCache = new Map<string, { data: any; expiresAt: number }>();
const videoCache = new Map<string, any>();
const pdfCache = new Map<string, any>();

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

async function selectionWayFetchJson(relPath: string, ttlMs = 120000): Promise<any> {
  const cached = jsonCache.get(relPath);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }
  const res = await fetch(`${SELECTIONWAY_API_BASE}${relPath}`, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'application/json, text/plain, */*',
      Referer: `${SELECTIONWAY_ORIGIN}/`,
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`Selection Way API HTTP ${res.status}`);
  }
  const text = await res.text();
  if (!text || text.trimStart().startsWith('<')) {
    throw new Error('Selection Way API returned non-JSON response');
  }
  const data = JSON.parse(text);
  if (ttlMs > 0) {
    setBounded(jsonCache, relPath, { data, expiresAt: Date.now() + ttlMs }, 400);
  }
  return data;
}

function resolveAbsoluteUrl(raw: any): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('/')) return `${SELECTIONWAY_ORIGIN}${s}`;
  try {
    return new URL(s, `${SELECTIONWAY_ORIGIN}/`).toString();
  } catch {
    return '';
  }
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

function toSubjectKey(label: string): string {
  const slug = String(label || 'all-classes')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'all-classes';
}

function cleanSubjectId(raw: string): string {
  return String(raw || '').replace(/^sw:/, '').trim();
}

export async function getSelectionWayBatches() {
  const json = await selectionWayFetchJson('/batches', 180000);
  const rawList = Array.isArray(json?.data) ? json.data : [];
  return rawList
    .filter((b: any) => b?.id)
    .map((b: any) => {
      const id = String(b.id).trim();
      const mrp = Number(b.price ?? 0) || 0;
      const price = Number(b.discountPrice ?? b.price ?? 0) || 0;
      const isFree = price === 0;
      const thumb = resolveAbsoluteUrl(b.thumbnail || b.banner || b.bannerSquare || '');
      const title = String(b.title || 'Selection Way Batch').trim();
      const faculty = String(b.faculty || '').trim();
      const category = String(b.category || 'SSC & Competitive').trim();
      const desc = String(b.description || '').trim();
      const discount =
        mrp > 0 && mrp > price ? String(Math.round(((mrp - price) / mrp) * 100)) : '0';

      return {
        id,
        name: title,
        title,
        description: faculty ? `${faculty} • ${desc || category}` : desc || category,
        image: thumb,
        thumbnail: thumb,
        logo: thumb,
        price,
        offerPrice: price,
        mrp,
        discount,
        validity: String(b.validity || '1 Year').trim(),
        startDate: '',
        endDate: '',
        examName: category,
        isFree,
        isEnrolled: true,
        isUnlocked: true,
        folderWiseCourse: false,
      };
    });
}

interface ParsedSelectionWayCourse {
  subjects: Array<{
    key: string;
    id: string;
    name: string;
    lectures: any[];
    pdfs: any[];
  }>;
  byKey: Map<string, { key: string; id: string; name: string; lectures: any[]; pdfs: any[] }>;
}

async function loadSelectionWayCourse(
  batchId: string,
  isAllowedMediaUrl: (u: string) => boolean
): Promise<ParsedSelectionWayCourse> {
  const json = await selectionWayFetchJson(
    `/batch_details?course_id=${encodeURIComponent(batchId)}&_r=${Date.now()}`,
    120000
  );
  const data = json?.data && typeof json.data === 'object' ? json.data : {};
  const rawClasses = Array.isArray(data.classes) ? data.classes : [];
  const rawSheets = Array.isArray(data.sheets) ? data.sheets : [];

  const byKey = new Map<
    string,
    { key: string; id: string; name: string; lectures: any[]; pdfs: any[] }
  >();
  const seenLecIds = new Set<string>();
  const seenPdfUrls = new Set<string>();

  const getBucket = (rawLabel: string) => {
    const cleanLabel = String(rawLabel || '').trim() || 'All Classes';
    const key = toSubjectKey(cleanLabel);
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = {
        key,
        id: `sw:${key}`,
        name: cleanLabel,
        lectures: [],
        pdfs: [],
      };
      byKey.set(key, bucket);
    }
    return bucket;
  };

  for (let i = 0; i < rawClasses.length; i += 1) {
    const cls = rawClasses[i];
    if (!cls || typeof cls !== 'object') continue;
    const id = String(cls.id || `${batchId}_class_${i}`).trim();
    if (!id || seenLecIds.has(id)) continue;

    const rawLink = resolveAbsoluteUrl(cls.raw_video_link || cls.videoUrl || '');
    const mp4List = Array.isArray(cls.mp4Recordings) ? cls.mp4Recordings : [];
    const qualities: Array<{ quality: string; url: string }> = [];
    for (const q of mp4List) {
      const qUrl = resolveAbsoluteUrl(q?.rawUrl || '');
      if (qUrl && isAllowedMediaUrl(qUrl)) {
        qualities.push({
          quality: String(q?.quality || 'MP4').trim(),
          url: qUrl,
        });
      }
    }

    const ytId = extractYoutubeId(rawLink);
    const validStreamUrl = rawLink && isAllowedMediaUrl(rawLink) ? rawLink : '';
    const primaryStream = ytId
      ? `https://www.youtube.com/watch?v=${ytId}`
      : validStreamUrl || qualities[0]?.url || '';
    if (!ytId && !primaryStream) continue;

    seenLecIds.add(id);

    const bucket = getBucket(String(cls.topic || 'All Classes'));
    const title = String(cls.title || 'Class Lecture').trim();
    const thumb =
      resolveAbsoluteUrl(cls.thumbnail || '') ||
      (ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : '');
    const classPdfs = Array.isArray(cls.class_pdfs) ? cls.class_pdfs : [];
    const firstValidPdf = classPdfs.find((p: any) => {
      const pu = resolveAbsoluteUrl(p?.url || '');
      return Boolean(pu && isAllowedMediaUrl(pu));
    });
    const firstPdfUrl = firstValidPdf ? resolveAbsoluteUrl(firstValidPdf.url) : '';
    const firstPdfProxy = firstPdfUrl
      ? `/api/disha/pdf-file?u=${encodeURIComponent(firstPdfUrl)}`
      : '';

    const lectureObj = {
      id,
      title,
      thumbnail: thumb,
      duration: String(cls.duration || '').trim(),
      date: String(cls.date || '').trim(),
      isLive: Boolean(cls.isLive),
      isLocked: false,
      hasPdf: Boolean(firstPdfProxy),
      pdfHref: firstPdfProxy || undefined,
      videoId: ytId || id,
      embedUrl: ytId
        ? `https://www.youtube.com/embed/${ytId}?autoplay=1&playsinline=1&rel=0`
        : '',
      streamUrl: primaryStream,
      qualities,
      recordingType: ytId ? '0' : 'selectionway',
      chapterId: bucket.id,
      resolvedBatchId: batchId,
      resolvedChapterId: bucket.id,
    };

    bucket.lectures.push(lectureObj);
    setBounded(videoCache, `${batchId}:${id}`, lectureObj);
    setBounded(videoCache, id, lectureObj);

    // Register inline class PDFs inside the same topic bucket (deduped by URL)
    for (let j = 0; j < classPdfs.length; j += 1) {
      const cp = classPdfs[j];
      const rawPdfUrl = resolveAbsoluteUrl(cp?.url || '');
      if (!rawPdfUrl || !isAllowedMediaUrl(rawPdfUrl) || seenPdfUrls.has(rawPdfUrl)) continue;
      seenPdfUrls.add(rawPdfUrl);
      const pdfId = String(cp?.id || `${id}_pdf_${j}`).trim();
      const pdfObj = {
        id: pdfId,
        title: String(cp?.name || `${title} Notes`).trim(),
        date: '',
        pdfUrl: `/api/disha/pdf-file?u=${encodeURIComponent(rawPdfUrl)}`,
        rawPdfUrl,
        pdfKey: '',
        encrypted: false,
        chapterId: bucket.id,
        resolvedBatchId: batchId,
        resolvedChapterId: bucket.id,
      };
      bucket.pdfs.push(pdfObj);
      setBounded(pdfCache, `${batchId}:${pdfId}`, pdfObj);
      setBounded(pdfCache, pdfId, pdfObj);
    }
  }

  // Register batch sheets (notes PDFs)
  for (let i = 0; i < rawSheets.length; i += 1) {
    const sh = rawSheets[i];
    if (!sh || typeof sh !== 'object') continue;
    const rawPdfUrl = resolveAbsoluteUrl(sh.url || '');
    if (!rawPdfUrl || !isAllowedMediaUrl(rawPdfUrl) || seenPdfUrls.has(rawPdfUrl)) continue;
    seenPdfUrls.add(rawPdfUrl);

    const bucket = getBucket(String(sh.topic || 'Class Notes PDF'));
    const pdfId = String(sh.id || `${batchId}_sheet_${i}`).trim();
    const pdfObj = {
      id: pdfId,
      title: String(sh.name || sh.classTitle || 'Class Notes PDF').trim(),
      date: '',
      pdfUrl: `/api/disha/pdf-file?u=${encodeURIComponent(rawPdfUrl)}`,
      rawPdfUrl,
      pdfKey: '',
      encrypted: false,
      chapterId: bucket.id,
      resolvedBatchId: batchId,
      resolvedChapterId: bucket.id,
    };
    bucket.pdfs.push(pdfObj);
    setBounded(pdfCache, `${batchId}:${pdfId}`, pdfObj);
    setBounded(pdfCache, pdfId, pdfObj);
  }

  const subjects = Array.from(byKey.values()).sort(
    (a, b) => b.lectures.length + b.pdfs.length - (a.lectures.length + a.pdfs.length)
  );
  return { subjects, byKey };
}

export async function getSelectionWaySubjects(
  batchId: string,
  isAllowedMediaUrl: (u: string) => boolean
) {
  const course = await loadSelectionWayCourse(batchId, isAllowedMediaUrl);
  const subjects = course.subjects.map((s) => ({
    id: s.id,
    title: s.name,
    name: s.name,
    image: '',
    parentId: '-1',
    isFolder: false,
    videosCount: s.lectures.length,
    pdfsCount: s.pdfs.length,
  }));

  return {
    subjects,
    emptyReason:
      subjects.length === 0
        ? 'No classes or PDF notes have been uploaded to this Selection Way batch yet.'
        : undefined,
  };
}

export async function getSelectionWayChapters(
  batchId: string,
  subjectId: string,
  isAllowedMediaUrl: (u: string) => boolean
) {
  const key = cleanSubjectId(subjectId);
  const course = await loadSelectionWayCourse(batchId, isAllowedMediaUrl).catch(() => null);
  const bucket = course?.byKey.get(key);
  const title = bucket?.name || 'All Classes & Notes';
  return [
    {
      id: `sw:${key}`,
      title,
      name: title,
      image: '',
      parentId: `sw:${key}`,
      videosCount: bucket?.lectures.length || 0,
      pdfsCount: bucket?.pdfs.length || 0,
    },
  ];
}

export async function getSelectionWayLectures(
  batchId: string,
  subjectId: string,
  isAllowedMediaUrl: (u: string) => boolean
) {
  const key = cleanSubjectId(subjectId);
  const course = await loadSelectionWayCourse(batchId, isAllowedMediaUrl);
  const bucket = course.byKey.get(key);
  return {
    lectures: bucket?.lectures || [],
    pdfs: bucket?.pdfs || [],
    subFolders: [] as any[],
  };
}

export async function getSelectionWayVideoById(
  batchId: string,
  lectureId: string,
  chapterId: string,
  isAllowedMediaUrl: (u: string) => boolean
) {
  let item = videoCache.get(`${batchId}:${lectureId}`) || videoCache.get(lectureId) || null;
  if (!item && batchId) {
    await getSelectionWayLectures(batchId, chapterId || 'all-classes', isAllowedMediaUrl).catch(
      () => null
    );
    item = videoCache.get(`${batchId}:${lectureId}`) || videoCache.get(lectureId) || null;
  }
  return item;
}

export async function getSelectionWayPdfById(
  batchId: string,
  lectureId: string,
  chapterId: string,
  isAllowedMediaUrl: (u: string) => boolean
) {
  let item = pdfCache.get(`${batchId}:${lectureId}`) || pdfCache.get(lectureId) || null;
  if (!item && batchId) {
    await getSelectionWayLectures(batchId, chapterId || 'all-classes', isAllowedMediaUrl).catch(
      () => null
    );
    item = pdfCache.get(`${batchId}:${lectureId}`) || pdfCache.get(lectureId) || null;
  }
  return item;
}

const PW_ORIGIN = 'https://nexusxpwlive.ai.studio';
const PW_API_BASE = `${PW_ORIGIN}/api`;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const jsonCache = new Map<string, { data: any; expiresAt: number }>();
const videoMetaCache = new Map<string, {
  id: string;
  batchId: string;
  subjectSlug: string;
  topicSlug: string;
  title: string;
  thumbnail: string;
  duration: string;
  date: string;
  isLive: boolean;
  urlType: string;
  rawUrl: string;
  firstPdfUrl: string;
}>();
const pdfMetaCache = new Map<string, any>();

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

async function pwFetchJson(relPath: string, ttlMs = 120000, timeoutMs = 15000): Promise<any> {
  const cached = jsonCache.get(relPath);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(`${PW_API_BASE}${relPath}`, {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'application/json',
          Referer: `${PW_ORIGIN}/`,
        },
        signal: AbortSignal.timeout(attempt === 0 ? timeoutMs : Math.max(timeoutMs, 20000)),
      });
      if (!res.ok) {
        if (res.status >= 500 && attempt === 0) continue;
        throw new Error(`PW API HTTP ${res.status}`);
      }
      const text = await res.text();
      if (!text || text.trimStart().startsWith('<')) {
        throw new Error('PW API returned non-JSON response');
      }
      const data = JSON.parse(text);
      if (ttlMs > 0) {
        setBounded(jsonCache, relPath, { data, expiresAt: Date.now() + ttlMs }, 600);
      }
      return data;
    } catch (err) {
      if (attempt === 1) throw err;
    }
  }
  throw new Error('PW API request failed');
}

function resolvePwUrl(raw: any): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('/')) return `${PW_ORIGIN}${s}`;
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

function encodePwChapterId(subjectSlug: string, topicSlug: string): string {
  return `pw:${encodeURIComponent(subjectSlug)}::${encodeURIComponent(topicSlug)}`;
}

function decodePwChapterId(rawChapterId: string, fallbackSubjectId = ''): {
  subjectSlug: string;
  topicSlug: string;
} {
  const clean = String(rawChapterId || '').replace(/^pw:/, '').trim();
  if (clean.includes('::')) {
    const idx = clean.indexOf('::');
    const rawSub = clean.slice(0, idx);
    const rawTop = clean.slice(idx + 2);
    try {
      return {
        subjectSlug: decodeURIComponent(rawSub),
        topicSlug: decodeURIComponent(rawTop),
      };
    } catch {
      return { subjectSlug: rawSub, topicSlug: rawTop };
    }
  }
  let cleanSub = String(fallbackSubjectId || '').replace(/^pw:/, '').trim();
  try {
    cleanSub = decodeURIComponent(cleanSub);
  } catch {
    // keep raw
  }
  return {
    subjectSlug: cleanSub || clean,
    topicSlug: clean,
  };
}

function mapPwBatch(b: any) {
  const id = String(b?.batchId || b?._id || '').trim();
  const title = String(b?.batchName || b?.name || 'PW Batch').trim();
  const thumb = resolvePwUrl(
    b?.batchImage ||
      (b?.previewImage?.baseUrl && b?.previewImage?.key
        ? `${b.previewImage.baseUrl}${b.previewImage.key}`
        : '')
  );
  const price = Number(b?.batchPrice ?? b?.price ?? 0) || 0;
  return {
    id,
    name: title,
    title,
    description: String(b?.byName || b?.language || 'Physics Wallah Live & Recorded Classes').trim(),
    image: thumb,
    thumbnail: thumb,
    logo: thumb,
    price,
    offerPrice: price,
    mrp: price,
    discount: '0',
    validity: String(b?.endDate || '').trim(),
    startDate: String(b?.startDate || '').trim(),
    endDate: String(b?.endDate || '').trim(),
    examName: String(b?.language || 'PW').trim(),
    isFree: price === 0,
    isEnrolled: true,
    isUnlocked: true,
    folderWiseCourse: false,
  };
}

function dedupeBatches(rawItems: any[]) {
  const seen = new Set<string>();
  const out: any[] = [];
  for (const item of rawItems) {
    const mapped = mapPwBatch(item);
    if (!mapped.id || seen.has(mapped.id)) continue;
    seen.add(mapped.id);
    out.push(mapped);
  }
  return out;
}

const PW_ALL_PAGES_PER_CHUNK = 12;
const PW_SEARCH_PAGES_PER_CHUNK = 4;

async function fetchPwPagesInWaves(
  buildPath: (p: number) => string,
  pages: number[],
  waveSize = 6,
  ttlMs = 300000
): Promise<{ rows: any[]; totalItems: number; totalPages: number; lastPage: number }> {
  const rows: any[] = [];
  let totalItems = 0;
  let totalPages = 0;
  let lastPage = pages[0] || 1;

  for (let i = 0; i < pages.length; i += waveSize) {
    const wave = pages.slice(i, i + waveSize);
    const results = await Promise.allSettled(
      wave.map((p) => pwFetchJson(buildPath(p), ttlMs, 12000))
    );
    let waveGotAny = false;
    for (let j = 0; j < results.length; j += 1) {
      const r = results[j];
      if (r.status === 'fulfilled' && r.value) {
        const val = r.value;
        if (Number(val.totalItems) > totalItems) totalItems = Number(val.totalItems);
        if (Number(val.totalPages) > totalPages) totalPages = Number(val.totalPages);
        if (Array.isArray(val.data) && val.data.length > 0) {
          rows.push(...val.data);
          lastPage = Math.max(lastPage, wave[j]);
          waveGotAny = true;
        }
      }
    }
    if (!waveGotAny && i > 0) break;
    if (totalPages > 0 && wave[wave.length - 1] >= totalPages) break;
  }

  return { rows, totalItems, totalPages, lastPage };
}

export async function getPwBatches(
  searchQuery = '',
  startPage = 1
): Promise<{
  batches: any[];
  totalItems: number;
  totalPages: number;
  currentPage: number;
  hasMore: boolean;
  nextPage: number;
}> {
  const q = String(searchQuery || '').trim();
  const safeStart = Math.max(1, Math.floor(Number(startPage) || 1));

  if (q) {
    const pages = Array.from(
      { length: PW_SEARCH_PAGES_PER_CHUNK },
      (_, idx) => safeStart + idx
    );
    const { rows, totalItems, totalPages, lastPage } = await fetchPwPagesInWaves(
      (p) => `/searchBatch?name=${encodeURIComponent(q)}&page=${p}`,
      pages,
      4,
      180000
    );
    const batches = dedupeBatches(rows);
    const effectiveTotalPages = totalPages || (batches.length > 0 ? lastPage : 0);
    const hasMore = effectiveTotalPages > 0 && lastPage < effectiveTotalPages && rows.length > 0;
    return {
      batches,
      totalItems: totalItems || batches.length,
      totalPages: effectiveTotalPages,
      currentPage: safeStart,
      hasMore,
      nextPage: lastPage + 1,
    };
  }

  const pages = Array.from(
    { length: PW_ALL_PAGES_PER_CHUNK },
    (_, idx) => safeStart + idx
  );
  const { rows, totalItems, totalPages, lastPage } = await fetchPwPagesInWaves(
    (p) => `/AllBatches?page=${p}`,
    pages,
    6,
    300000
  );
  const batches = dedupeBatches(rows);
  if (batches.length === 0 && safeStart === 1) {
    throw new Error('Unable to load PW batches right now.');
  }
  const effectiveTotalPages = totalPages || (batches.length > 0 ? lastPage : 0);
  const hasMore = effectiveTotalPages > 0 && lastPage < effectiveTotalPages && rows.length > 0;
  return {
    batches,
    totalItems: totalItems || batches.length,
    totalPages: effectiveTotalPages,
    currentPage: safeStart,
    hasMore,
    nextPage: lastPage + 1,
  };
}

export async function getPwSubjects(batchId: string) {
  const json = await pwFetchJson(
    `/BatchInfo?BatchId=${encodeURIComponent(batchId)}&Type=details`,
    180000,
    15000
  );
  const rawSubjects = Array.isArray(json?.data?.subjects) ? json.data.subjects : [];
  const subjects = rawSubjects
    .filter((s: any) => s?.slug || s?._id)
    .map((s: any) => {
      const slug = String(s.slug || s._id).trim();
      const name = String(s.subject || s.name || 'Subject').trim();
      const img =
        s?.imageId?.baseUrl && s?.imageId?.key
          ? `${String(s.imageId.baseUrl).replace(/\/+$/, '/')}${String(s.imageId.key).replace(/^\/+/, '')}`
          : '';
      return {
        id: `pw:${encodeURIComponent(slug)}`,
        title: name,
        name,
        image: resolvePwUrl(img),
        parentId: '-1',
        isFolder: false,
        videosCount: Number(s.lectureCount || 0) || 0,
        pdfsCount: 0,
      };
    });

  return {
    subjects,
    emptyReason:
      subjects.length === 0
        ? 'No subjects have been added to this PW batch yet.'
        : undefined,
  };
}

export async function getPwChapters(batchId: string, subjectId: string) {
  let cleanSlug = String(subjectId || '').replace(/^pw:/, '').trim();
  try {
    cleanSlug = decodeURIComponent(cleanSlug);
  } catch {
    // keep raw
  }
  const json = await pwFetchJson(
    `/SubjectInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(cleanSlug)}`,
    120000,
    15000
  );
  const rawChapters = Array.isArray(json?.data) ? json.data : [];
  const chapters = rawChapters
    .filter((c: any) => c?.slug || c?._id)
    .map((c: any) => {
      const topicSlug = String(c.slug || c._id).trim();
      const name = String(c.name || c.batchName || topicSlug).trim();
      return {
        id: encodePwChapterId(cleanSlug, topicSlug),
        title: name,
        name,
        image: '',
        parentId: `pw:${encodeURIComponent(cleanSlug)}`,
        videosCount: Number(c.lectureVideos || c.videos || 0) || 0,
        pdfsCount: Number(c.notes || 0) || 0,
      };
    });

  return chapters;
}

function buildLazyPwPdfUrl(
  batchId: string,
  subjectSlug: string,
  topicSlug: string,
  pdfId: string,
  attachmentId: string,
  name: string
): string {
  const qs = new URLSearchParams({
    batchId,
    subjectId: subjectSlug,
    pdfId,
    topicId: topicSlug,
  });
  if (attachmentId) qs.set('attachmentId', attachmentId);
  if (name) qs.set('name', name);
  return `/api/pw/pdf?${qs.toString()}`;
}

export async function getPwLectures(
  batchId: string,
  subjectIdParam: string,
  chapterIdParam: string
) {
  const { subjectSlug, topicSlug } = decodePwChapterId(chapterIdParam, subjectIdParam);
  const encodedCh = encodePwChapterId(subjectSlug, topicSlug);

  const [vidRes, notesRes, dppRes] = await Promise.allSettled([
    pwFetchJson(
      `/TopicInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectSlug)}&TopicId=${encodeURIComponent(topicSlug)}&ContentType=videos&page=1`,
      120000,
      15000
    ),
    pwFetchJson(
      `/TopicInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectSlug)}&TopicId=${encodeURIComponent(topicSlug)}&ContentType=notes&page=1`,
      120000,
      15000
    ),
    pwFetchJson(
      `/TopicInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectSlug)}&TopicId=${encodeURIComponent(topicSlug)}&ContentType=DppNotes&page=1`,
      120000,
      15000
    ),
  ]);

  const rawVideos =
    vidRes.status === 'fulfilled' && Array.isArray(vidRes.value?.data) ? vidRes.value.data : [];
  const rawNotes =
    notesRes.status === 'fulfilled' && Array.isArray(notesRes.value?.data)
      ? notesRes.value.data
      : [];
  const rawDpps =
    dppRes.status === 'fulfilled' && Array.isArray(dppRes.value?.data) ? dppRes.value.data : [];

  const pdfs: any[] = [];
  const seenPdfKeys = new Set<string>();
  const firstPdfBySchedule = new Map<string, string>();

  const collectPdfs = (items: any[], fallbackLabel: string) => {
    for (const item of items) {
      const scheduleId = String(item?._id || '').trim();
      if (!scheduleId) continue;
      const date = String(item?.date || item?.startTime || '').trim();
      const homeworks = Array.isArray(item?.homeworkIds) ? item.homeworkIds : [];
      for (const hw of homeworks) {
        const hwTopic = String(hw?.topic || hw?.note || fallbackLabel).trim();
        const atts = Array.isArray(hw?.attachmentIds) ? hw.attachmentIds : [];
        for (const att of atts) {
          const attId = String(att?._id || '').trim();
          const attName = String(att?.name || `${hwTopic}.pdf`).trim();
          const dedupeKey = `${scheduleId}:${attId || attName}`;
          if (seenPdfKeys.has(dedupeKey)) continue;
          seenPdfKeys.add(dedupeKey);

          const pdfUrl = buildLazyPwPdfUrl(
            batchId,
            subjectSlug,
            topicSlug,
            scheduleId,
            attId,
            attName
          );
          if (!firstPdfBySchedule.has(scheduleId)) {
            firstPdfBySchedule.set(scheduleId, pdfUrl);
          }
          const pdfEntryId = attId || `${scheduleId}_${pdfs.length}`;
          const pdfObj = {
            id: pdfEntryId,
            title: hwTopic || attName.replace(/\.pdf$/i, ''),
            date,
            pdfUrl,
            rawPdfUrl: pdfUrl,
            pdfKey: '',
            encrypted: false,
            chapterId: encodedCh,
            resolvedBatchId: batchId,
            resolvedChapterId: encodedCh,
          };
          pdfs.push(pdfObj);
          setBounded(pdfMetaCache, `${batchId}:${pdfEntryId}`, pdfObj);
          setBounded(pdfMetaCache, pdfEntryId, pdfObj);
        }
      }
    }
  };

  collectPdfs(rawNotes, 'Class Notes');
  collectPdfs(rawDpps, 'DPP Notes');

  const lectures: any[] = [];
  for (const item of rawVideos) {
    const id = String(item?._id || '').trim();
    if (!id) continue;
    const vd = item?.videoDetails || {};
    const title = String(item?.topic || vd?.name || 'PW Lecture').trim();
    const thumbnail = resolvePwUrl(vd?.image || '');
    const duration = String(vd?.duration || '').trim();
    const date = String(item?.date || item?.startTime || '').trim();
    const status = String(item?.status || '').toUpperCase();
    const isLive = status === 'LIVE';
    const urlType = String(item?.urlType || '').toLowerCase();
    const rawUrl = String(vd?.videoUrl || vd?.embedCode || item?.url || '').trim();
    const ytId = urlType === 'youtube' ? extractYoutubeId(rawUrl) : extractYoutubeId(rawUrl);
    const firstPdfUrl = firstPdfBySchedule.get(id) || '';

    setBounded(videoMetaCache, `${batchId}:${id}`, {
      id,
      batchId,
      subjectSlug,
      topicSlug,
      title,
      thumbnail,
      duration,
      date,
      isLive,
      urlType,
      rawUrl,
      firstPdfUrl,
    });
    setBounded(videoMetaCache, id, {
      id,
      batchId,
      subjectSlug,
      topicSlug,
      title,
      thumbnail,
      duration,
      date,
      isLive,
      urlType,
      rawUrl,
      firstPdfUrl,
    });

    lectures.push({
      id,
      title,
      thumbnail: thumbnail || (ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : ''),
      duration,
      date,
      isLive,
      isLocked: false,
      hasPdf: Boolean(firstPdfUrl),
      pdfHref: firstPdfUrl || undefined,
      videoId: ytId || id,
      embedUrl: ytId
        ? `https://www.youtube.com/embed/${ytId}?autoplay=1&playsinline=1&rel=0`
        : '',
      streamUrl: ytId ? `https://www.youtube.com/watch?v=${ytId}` : '',
      qualities: [],
      recordingType: ytId ? '0' : 'pw',
      chapterId: encodedCh,
      resolvedBatchId: batchId,
      resolvedChapterId: encodedCh,
    });
  }

  return { lectures, pdfs, subFolders: [] as any[] };
}

export async function getPwVideoById(
  batchId: string,
  lectureId: string,
  chapterId: string,
  isAllowedMediaUrl: (u: string) => boolean
) {
  let meta = videoMetaCache.get(`${batchId}:${lectureId}`) || videoMetaCache.get(lectureId) || null;
  if (!meta && batchId && chapterId) {
    await getPwLectures(batchId, '', chapterId).catch(() => null);
    meta = videoMetaCache.get(`${batchId}:${lectureId}`) || videoMetaCache.get(lectureId) || null;
  }

  const decoded = decodePwChapterId(chapterId);
  const effBatchId = meta?.batchId || batchId;
  const effSubjectSlug = meta?.subjectSlug || decoded.subjectSlug;
  if (!effBatchId || !effSubjectSlug || !lectureId) {
    return null;
  }

  const ytFromMeta = meta?.rawUrl ? extractYoutubeId(meta.rawUrl) : '';
  if (ytFromMeta) {
    return {
      id: lectureId,
      title: meta?.title || 'PW Lecture',
      thumbnail: meta?.thumbnail || `https://i.ytimg.com/vi/${ytFromMeta}/hqdefault.jpg`,
      duration: meta?.duration || '',
      date: meta?.date || '',
      isLive: Boolean(meta?.isLive),
      videoId: ytFromMeta,
      embedUrl: `https://www.youtube.com/embed/${ytFromMeta}?autoplay=1&playsinline=1&rel=0`,
      streamUrl: `https://www.youtube.com/watch?v=${ytFromMeta}`,
      qualities: [],
      drmLicenseUrl: '',
      drmLicenseToken: '',
      recordingType: '0',
    };
  }

  const qs = new URLSearchParams({
    batchId: effBatchId,
    subjectId: effSubjectSlug,
    childId: lectureId,
  });
  const json = await pwFetchJson(`/lecture-stream?${qs.toString()}`, 0, 15000);
  const data = json?.data || {};

  const candidates = [
    data?.mpd_url,
    data?.m3u8_url,
    data?.hls_url,
    data?.url,
    data?.videoUrl,
    data?.signedUrl,
    data?.proxyUrl,
  ]
    .map((u) => resolvePwUrl(u))
    .filter(Boolean);

  for (const cand of candidates) {
    const ytId = extractYoutubeId(cand);
    if (ytId) {
      return {
        id: lectureId,
        title: meta?.title || data?.topic || 'PW Lecture',
        thumbnail: meta?.thumbnail || `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
        duration: meta?.duration || '',
        date: meta?.date || '',
        isLive: Boolean(meta?.isLive),
        videoId: ytId,
        embedUrl: `https://www.youtube.com/embed/${ytId}?autoplay=1&playsinline=1&rel=0`,
        streamUrl: `https://www.youtube.com/watch?v=${ytId}`,
        qualities: [],
        drmLicenseUrl: '',
        drmLicenseToken: '',
        recordingType: '0',
      };
    }
  }

  const streamUrl = candidates.find((u) => isAllowedMediaUrl(u)) || '';
  if (!streamUrl) return null;

  const clearKeysObj: Record<string, string> = {};
  if (data?.clearKeys && typeof data.clearKeys === 'object') {
    for (const [k, v] of Object.entries(data.clearKeys)) {
      const kidClean = String(k || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
      const keyClean = String(v || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
      if (kidClean.length === 32 && keyClean.length === 32) {
        clearKeysObj[kidClean] = keyClean;
      }
    }
  } else if (data?.kid && data?.key) {
    const kidClean = String(data.kid).replace(/[^0-9a-fA-F]/g, '').toLowerCase();
    const keyClean = String(data.key).replace(/[^0-9a-fA-F]/g, '').toLowerCase();
    if (kidClean.length === 32 && keyClean.length === 32) {
      clearKeysObj[kidClean] = keyClean;
    }
  }
  const hasClearKeys = Object.keys(clearKeysObj).length > 0;

  return {
    id: lectureId,
    title: meta?.title || data?.topic || 'PW Lecture',
    thumbnail: meta?.thumbnail || '',
    duration: meta?.duration || '',
    date: meta?.date || '',
    isLive: Boolean(meta?.isLive),
    videoId: lectureId,
    embedUrl: '',
    streamUrl,
    qualities: [],
    drmLicenseUrl: hasClearKeys ? 'clearkey' : '',
    drmLicenseToken: hasClearKeys ? JSON.stringify(clearKeysObj) : '',
    recordingType: 'pw',
  };
}

export async function getPwPdfById(
  batchId: string,
  lectureId: string,
  chapterId: string
) {
  let item = pdfMetaCache.get(`${batchId}:${lectureId}`) || pdfMetaCache.get(lectureId) || null;
  if (!item && batchId && chapterId) {
    await getPwLectures(batchId, '', chapterId).catch(() => null);
    item = pdfMetaCache.get(`${batchId}:${lectureId}`) || pdfMetaCache.get(lectureId) || null;
  }
  if (!item) {
    const decoded = decodePwChapterId(chapterId);
    if (batchId && decoded.subjectSlug && lectureId) {
      const url = buildLazyPwPdfUrl(
        batchId,
        decoded.subjectSlug,
        decoded.topicSlug,
        lectureId,
        '',
        'PW Notes.pdf'
      );
      return {
        id: lectureId,
        title: 'PW Notes',
        pdfUrl: url,
        rawPdfUrl: url,
        pdfKey: '',
        encrypted: false,
      };
    }
  }
  return item;
}

export async function resolvePwPdfMediaUrl(params: {
  batchId: string;
  subjectId: string;
  pdfId: string;
  attachmentId?: string;
  topicId?: string;
}): Promise<{ url: string; filename: string } | null> {
  const qs = new URLSearchParams({
    BatchId: params.batchId,
    SubjectId: params.subjectId,
    PdfId: params.pdfId,
  });
  if (params.attachmentId) qs.set('AttachmentId', params.attachmentId);
  if (params.topicId) qs.set('TopicId', params.topicId);
  const json = await pwFetchJson(`/GetPdf?${qs.toString()}`, 0, 20000);
  const url = resolvePwUrl(json?.data?.url || '');
  if (!url) return null;
  const filename = String(json?.data?.name || 'PW-Notes.pdf').replace(/[^\w.\- ()]/g, '_');
  return { url, filename };
}

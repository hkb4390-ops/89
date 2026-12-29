const KGS_API_BASE = 'https://admin2.khanglobalstudies.com/api';
const KGS_FREE_BATCH_ID = 'kgs-free-classes';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const jsonCache = new Map<string, { data: any; expiresAt: number }>();
const videoCache = new Map<string, any>();

function setBounded<T>(map: Map<string, T>, key: string, value: T, maxSize = 2000) {
  if (map.size > maxSize) {
    let removed = 0;
    for (const k of map.keys()) {
      map.delete(k);
      if (++removed >= 200) break;
    }
  }
  map.set(key, value);
}

async function kgsFetchJson(relPath: string, ttlMs = 180000): Promise<any> {
  const cached = jsonCache.get(relPath);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const res = await fetch(`${KGS_API_BASE}${relPath}`, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    throw new Error(`KGS API HTTP ${res.status}`);
  }
  const data = await res.json();
  if (ttlMs > 0) {
    setBounded(jsonCache, relPath, { data, expiresAt: Date.now() + ttlMs }, 400);
  }
  return data;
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

function resolveKgsThumb(item: any): string {
  const raw =
    item?.image?.thumb ||
    item?.image?.medium ||
    item?.image?.large ||
    item?.thumb ||
    '';
  const s = String(raw || '').trim();
  return /^https?:\/\//i.test(s) ? s : '';
}

export async function getKgsBatches() {
  const [freeRes, p1Res, p2Res, p3Res] = await Promise.allSettled([
    kgsFetchJson('/free-videos', 300000),
    kgsFetchJson('/courses?page=1', 300000),
    kgsFetchJson('/courses?page=2', 300000),
    kgsFetchJson('/courses?page=3', 300000),
  ]);

  const freeGroups =
    freeRes.status === 'fulfilled' && Array.isArray(freeRes.value) ? freeRes.value : [];
  const totalFreeVideos = freeGroups.reduce(
    (sum: number, g: any) => sum + (Array.isArray(g?.videos) ? g.videos.length : 0),
    0
  );

  const batches: any[] = [];
  if (freeGroups.length > 0 && totalFreeVideos > 0) {
    batches.push({
      id: KGS_FREE_BATCH_ID,
      name: `KGS Free Classes (${totalFreeVideos} Videos · Khan Sir & All Exams)`,
      title: `KGS Free Classes (${totalFreeVideos} Videos · Khan Sir & All Exams)`,
      description: 'Official public Khan Global Studies free lectures across 10 exam categories',
      image:
        freeGroups[0]?.videos?.[0]?.thumb ||
        'https://assets.khanglobalstudies.com/x/Images/logos/logo.png',
      thumbnail:
        freeGroups[0]?.videos?.[0]?.thumb ||
        'https://assets.khanglobalstudies.com/x/Images/logos/logo.png',
      logo: 'https://assets.khanglobalstudies.com/x/Images/logos/logo.png',
      price: 0,
      offerPrice: 0,
      mrp: 0,
      discount: '0',
      validity: 'Lifetime',
      startDate: '',
      endDate: '',
      examName: 'Free Classes',
      isFree: true,
      isEnrolled: true,
      isUnlocked: true,
      folderWiseCourse: false,
    });
  }

  const seen = new Set<string>(batches.map((b) => b.id));
  for (const res of [p1Res, p2Res, p3Res]) {
    if (res.status !== 'fulfilled') continue;
    const rows = Array.isArray(res.value?.data) ? res.value.data : [];
    for (const c of rows) {
      const id = String(c?.id || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const title = String(c?.title || 'KGS Course').trim();
      const price = Number(c?.price ?? 0) || 0;
      const mrp = Number(c?.non_discount_price ?? price) || price;
      const thumb = resolveKgsThumb(c);
      const isFree = Boolean(c?.is_free === 1 || price === 0);
      batches.push({
        id,
        name: title,
        title,
        description: String(c?.duration || (isFree ? 'Free Course' : 'KGS Course')).trim(),
        image: thumb,
        thumbnail: thumb,
        logo: thumb,
        price,
        offerPrice: price,
        mrp,
        discount: mrp > price && mrp > 0 ? String(Math.round(((mrp - price) / mrp) * 100)) : '0',
        validity: String(c?.end_at || c?.duration || '').trim(),
        startDate: String(c?.published_at || c?.registration_at || '').trim(),
        endDate: String(c?.end_at || '').trim(),
        examName: isFree ? 'Free' : 'KGS',
        isFree,
        isEnrolled: false,
        isUnlocked: isFree,
        folderWiseCourse: false,
      });
    }
  }

  if (batches.length === 0) {
    throw new Error('Unable to load Khan Global Studies courses.');
  }
  return batches;
}

export async function getKgsSubjects(batchId: string) {
  if (batchId === KGS_FREE_BATCH_ID) {
    const groups = await kgsFetchJson('/free-videos', 300000);
    const list = Array.isArray(groups) ? groups : [];
    const subjects = list
      .filter((g: any) => Array.isArray(g?.videos) && g.videos.length > 0)
      .map((g: any) => {
        const gid = String(g.id ?? g.type).trim();
        const name = String(g.type || 'Free Videos').trim();
        return {
          id: `kgs-free:${encodeURIComponent(gid)}`,
          title: name,
          name,
          image: String(g.videos?.[0]?.thumb || '').trim(),
          parentId: '-1',
          isFolder: false,
          videosCount: g.videos.length,
          pdfsCount: 0,
        };
      });
    return {
      subjects,
      emptyReason:
        subjects.length === 0 ? 'No free Khan Global Studies videos found right now.' : undefined,
    };
  }

  const course = await kgsFetchJson(`/courses/${encodeURIComponent(batchId)}`, 180000);
  const classrooms = Array.isArray(course?.classroom) ? course.classroom : [];
  const subjects = classrooms.map((cl: any) => {
    const cid = String(cl?.id || '').trim();
    const name = String(cl?.name || 'Subject').trim();
    return {
      id: `kgs:${encodeURIComponent(cid)}`,
      title: name,
      name,
      image: '',
      parentId: '-1',
      isFolder: false,
      videosCount: Number(cl?.videos || 0) || 0,
      pdfsCount: Number(cl?.notes || 0) || 0,
    };
  });

  return {
    subjects,
    emptyReason:
      subjects.length === 0
        ? 'This KGS batch does not expose public subjects without a KGS student login.'
        : 'KGS paid batch lectures and PDF notes require a KGS student login; browse "KGS Free Classes" for open lectures.',
  };
}

export async function getKgsChapters(batchId: string, subjectId: string) {
  if (batchId === KGS_FREE_BATCH_ID) {
    const cleanId = decodeURIComponent(String(subjectId || '').replace(/^kgs-free:/, '').trim());
    const groups = await kgsFetchJson('/free-videos', 300000);
    const group = (Array.isArray(groups) ? groups : []).find(
      (g: any) => String(g?.id ?? g?.type).trim() === cleanId
    );
    const title = String(group?.type || 'Free Lectures').trim();
    const count = Array.isArray(group?.videos) ? group.videos.length : 0;
    return [
      {
        id: `kgs-free:${encodeURIComponent(cleanId)}`,
        title,
        name: title,
        image: '',
        parentId: `kgs-free:${encodeURIComponent(cleanId)}`,
        videosCount: count,
        pdfsCount: 0,
      },
    ];
  }

  return [
    {
      id: String(subjectId || ''),
      title: 'All Classes & Notes',
      name: 'All Classes & Notes',
      image: '',
      parentId: String(subjectId || ''),
      videosCount: 0,
      pdfsCount: 0,
    },
  ];
}

export async function getKgsLectures(batchId: string, subjectIdParam: string) {
  if (batchId !== KGS_FREE_BATCH_ID) {
    return { lectures: [] as any[], pdfs: [] as any[], subFolders: [] as any[] };
  }

  const cleanId = decodeURIComponent(String(subjectIdParam || '').replace(/^kgs-free:/, '').trim());
  const groups = await kgsFetchJson('/free-videos', 300000);
  const group = (Array.isArray(groups) ? groups : []).find(
    (g: any) => String(g?.id ?? g?.type).trim() === cleanId
  );
  const rawVideos = Array.isArray(group?.videos) ? group.videos : [];
  const lectures: any[] = [];

  for (const v of rawVideos) {
    const ytId = extractYoutubeId(String(v?.url || ''));
    if (!ytId) continue;
    const id = `kgs_fv_${String(v?.id || ytId)}`;
    const title = String(v?.title || 'Khan Global Studies Lecture').trim();
    const thumb = String(v?.thumb || `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`).trim();
    const lectureObj = {
      id,
      title,
      thumbnail: thumb,
      duration: '',
      date: '',
      isLive: false,
      isLocked: false,
      hasPdf: false,
      videoId: ytId,
      embedUrl: `https://www.youtube.com/embed/${ytId}?autoplay=1&playsinline=1&rel=0`,
      streamUrl: `https://www.youtube.com/watch?v=${ytId}`,
      qualities: [],
      recordingType: '0',
      chapterId: `kgs-free:${encodeURIComponent(cleanId)}`,
      resolvedBatchId: KGS_FREE_BATCH_ID,
      resolvedChapterId: `kgs-free:${encodeURIComponent(cleanId)}`,
    };
    lectures.push(lectureObj);
    setBounded(videoCache, `${KGS_FREE_BATCH_ID}:${id}`, lectureObj);
    setBounded(videoCache, id, lectureObj);
  }

  return { lectures, pdfs: [] as any[], subFolders: [] as any[] };
}

export async function getKgsVideoById(
  batchId: string,
  lectureId: string,
  chapterId: string
) {
  let item = videoCache.get(`${batchId}:${lectureId}`) || videoCache.get(lectureId) || null;
  if (!item && batchId === KGS_FREE_BATCH_ID && chapterId) {
    await getKgsLectures(batchId, chapterId).catch(() => null);
    item = videoCache.get(`${batchId}:${lectureId}`) || videoCache.get(lectureId) || null;
  }
  return item;
}

export async function getKgsPdfById() {
  return null;
}

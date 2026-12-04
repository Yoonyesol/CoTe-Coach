import { SolvedAcUser } from '../types/user';
import { SolvedAcProblem } from '../types/problem';

// Supabase Edge Function URL: solved.ac API v4 프록시
// - v4는 x-client-id / x-client-secret 이 필요하고, 브라우저/로컬 서버 직접 호출은 Cloudflare에 막힘
// - 시크릿은 Edge Function 환경변수에만 보관하고, 프론트는 프록시만 호출함 (로컬/배포 공통)
const SUPABASE_PROXY_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/solved-ac-proxy`;

async function proxyFetch<T>(path: string, params: Record<string, any> = {}): Promise<T> {
  const queryString = new URLSearchParams(
    Object.entries(params).map(([k, v]) => [k, String(v)])
  ).toString();
  const fullPath = `${path}${queryString ? '?' + queryString : ''}`;

  const response = await fetch(
    `${SUPABASE_PROXY_URL}?path=${encodeURIComponent(fullPath)}`,
    {
      headers: {
        'Authorization': `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}`
      }
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    console.error('[Solved.ac] proxyFetch 실패:', { status: response.status, body: errorText });
    throw new Error(`Proxy request failed: ${response.status}`);
  }

  return await response.json() as T;
}

/**
 * 사용자 정보 가져오기 (v4: GET /users/{handle})
 */
export const fetchSolvedAcUser = async (handle: string): Promise<SolvedAcUser> => {
  try {
    const data = await proxyFetch<any>(`/users/${encodeURIComponent(handle)}`);
    return {
      handle: data.handle,
      tier: data.tier ?? 0,
      rank: data.rank ?? 0,
      solvedCount: data.solvedCount ?? 0,
      exp: data.exp ?? 0,
      rating: data.rating ?? 0,
    };
  } catch (error: any) {
    console.error('[Solved.ac] fetchSolvedAcUser 실패:', { message: error.message });
    throw error;
  }
};

/**
 * 문제 검색 (v4: GET /problems?q=...)
 * 기존 v3 응답 형태({ count, items })로 변환해서 반환
 */
export const searchSolvedAcProblems = async (query: string, page: number = 1): Promise<{ count: number; items: SolvedAcProblem[] }> => {
  try {
    const data = await proxyFetch<any>('/problems', { q: query, page });
    const items: SolvedAcProblem[] = (data.problems ?? []).map((p: any) => {
      const titles: any[] = p.titles ?? [];
      const title = titles.find(t => t.language === 'ko') ?? titles.find(t => t.isOriginal) ?? titles[0];
      return {
        problemId: p.problemId,
        titleKo: title?.title ?? String(p.problemId),
        level: p.level,
        tags: (p.tags ?? []).map((t: any) => ({
          key: t.key,
          bojTagId: t.id,
          displayNames: [],
        })),
      };
    });
    return { count: data.total ?? items.length, items };
  } catch (error: any) {
    console.error('[Solved.ac] searchSolvedAcProblems 실패:', { message: error.message });
    throw error;
  }
};

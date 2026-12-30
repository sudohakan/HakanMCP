import { jest } from '@jest/globals';
import os from 'node:os';
import path from 'node:path';

const SPACE_ID = 'abcdefghij0123456789';
const SPACE = {
  id: SPACE_ID,
  title: 'Demo Docs',
  visibility: 'public',
  revision: 'rev1',
  urls: { published: 'https://acme.gitbook.io/demo/' },
};
const PAGES = [
  { id: 'p1', title: 'Intro', slug: 'intro', path: 'intro' },
  { id: 'p2', title: 'API', slug: 'api', path: 'api', pages: [{ id: 'p3', title: 'Auth', slug: 'auth', path: 'api/auth' }] },
];

type Handler = (args: unknown) => Promise<{ content: Array<{ text: string }>; meta?: Record<string, string> }>;

/** Loads the tool with GitBook's API replaced by a route table; an unlisted route answers 404. */
const loadTool = async (extraRoutes: Record<string, unknown> = {}) => {
  jest.resetModules();
  process.env.GITBOOK_SYNC_BASE = path.join(os.tmpdir(), 'gitbook-sync-absent');
  const routes: Record<string, unknown> = {
    '/orgs': { items: [{ id: 'org1' }] },
    '/orgs/org1/spaces': { items: [SPACE] },
    [`/spaces/${SPACE_ID}`]: SPACE,
    [`/spaces/${SPACE_ID}/content`]: { pages: PAGES },
    ...extraRoutes,
  };
  const fetchMock = jest.fn(async (url: string) => {
    const route = url.replace('https://api.gitbook.com/v1', '');
    const found = route in routes;
    return {
      ok: found,
      status: found ? 200 : 404,
      statusText: found ? 'OK' : 'Not Found',
      json: async () => routes[route],
      text: async () => JSON.stringify(routes[route] ?? ''),
    };
  });
  await jest.unstable_mockModule('node-fetch', () => ({ default: fetchMock }));
  const { gitbookTools } = await import('../src/tools/gitbook');
  return { handler: gitbookTools[0]!.handler as Handler, fetchMock };
};

const pageRoute = (rest: string) => `/spaces/${SPACE_ID}/revisions/rev1/${rest}`;

describe('GitBook tool', () => {
  const originalSyncBase = process.env.GITBOOK_SYNC_BASE;
  afterAll(() => {
    if (originalSyncBase === undefined) delete process.env.GITBOOK_SYNC_BASE;
    else process.env.GITBOOK_SYNC_BASE = originalSyncBase;
  });

  it('lists nested pages with their full path', async () => {
    const { handler } = await loadTool();
    const result = await handler({ action: 'listPages', path: 'https://acme.gitbook.io/demo' });
    const parsed = JSON.parse(result.content[0].text) as { spaceId: string; pages: Array<{ path: string }> };
    expect(parsed.spaceId).toBe(SPACE_ID);
    expect(parsed.pages.map((p) => p.path)).toEqual(['intro', 'api', 'api/auth']);
  });

  it('reads the page named in the URL', async () => {
    const { handler } = await loadTool({
      [pageRoute('path/api/auth')]: { id: 'p3', title: 'Auth', markdown: '# Auth' },
    });
    const result = await handler({ action: 'getPage', path: 'https://acme.gitbook.io/demo/api/auth' });
    expect(result.content[0].text).toBe('# Auth');
    expect(result.meta?.pageId).toBe('p3');
  });

  it('finds the page in the content tree when the path lookup fails', async () => {
    const { handler } = await loadTool({ [pageRoute('page/p3')]: { id: 'p3', title: 'Auth', markdown: 'from tree' } });
    const result = await handler({ action: 'getPage', path: 'https://acme.gitbook.io/demo/api/auth' });
    expect(result.content[0].text).toBe('from tree');
  });

  it('returns the first page when only the space is given', async () => {
    const { handler } = await loadTool({ [pageRoute('page/p1')]: { id: 'p1', title: 'Intro', markdown: 'hello' } });
    const result = await handler({ action: 'getPage', path: SPACE_ID });
    expect(result.content[0].text).toBe('hello');
  });

  it('encodes the search term and shortens snippets', async () => {
    const { handler } = await loadTool({
      [`/spaces/${SPACE_ID}/search?query=a%26b`]: { items: [{ id: 'p1', title: 'Intro', path: 'intro', body: 'x'.repeat(900) }] },
    });
    const result = await handler({ action: 'searchContent', path: SPACE_ID, searchTerm: 'a&b' });
    const parsed = JSON.parse(result.content[0].text) as { matchCount: number; results: Array<{ snippet: string }> };
    expect(parsed.matchCount).toBe(1);
    expect(parsed.results[0].snippet).toHaveLength(500);
  });

  it('returns space metadata', async () => {
    const { handler } = await loadTool();
    const result = await handler({ action: 'getMetadata', path: 'demo' });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ id: SPACE_ID, title: 'Demo Docs', revision: 'rev1' });
  });

  it('serves a repeated request from the cache', async () => {
    const { handler, fetchMock } = await loadTool();
    await handler({ action: 'getMetadata', path: SPACE_ID });
    await handler({ action: 'getMetadata', path: SPACE_ID });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ action: 'getMetadata', path: 'zzzzzzzzzz0123456789' }, /GitBook API 404/],
    [{ action: 'getMetadata', path: 'no-such-space' }, /Space not found/],
    [{ action: 'searchContent', path: SPACE_ID }, /searchTerm required/],
    [{ action: 'updatePage', path: SPACE_ID }, /markdown content required/],
  ])('rejects %j', async (args, expected) => {
    const { handler } = await loadTool();
    await expect(handler(args)).rejects.toThrow(expected);
  });
});

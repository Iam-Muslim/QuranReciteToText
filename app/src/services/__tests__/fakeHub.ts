/**
 * In-memory Hugging Face Hub for offline tests. It answers the same HTTP calls
 * as the real Hub (tree, commits, preupload, LFS, commit, resolve), so the app
 * and the real `@huggingface/hub` library run unchanged against it.
 */
import { createHash, randomBytes } from 'node:crypto';

interface StoredFile { bytes: Buffer; oid: string; lfsOid?: string }
interface Commit { id: string; title: string; date: string; files: Map<string, StoredFile> }
interface Repo { private: boolean; commits: Commit[] }

const HUB = 'https://huggingface.co';
const LFS_EXTENSIONS = /\.(mp3|wav|m4a|ogg|flac|aac|opus)$/i;
/** Small on purpose, so ordinary tests already cover paged listings. */
const TREE_PAGE_SIZE = 3;

const hash = (algorithm: string, bytes: Buffer) => createHash(algorithm).update(bytes).digest('hex');
const gitOid = (bytes: Buffer) => hash('sha1', Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]));
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export class FakeHub {
  repos = new Map<string, Repo>();
  /** Token -> account name. */
  tokens = new Map<string, string>();
  requests: string[] = [];
  /** Bytes sent to LFS storage: proves what was really uploaded. */
  uploadedLfsBytes = 0;
  /** Runs before every request; return a Response or throw to simulate a fault. */
  intercept: ((method: string, path: string) => Response | void | Promise<Response | void>) | null = null;
  private lfs = new Map<string, Buffer>();
  private parts = new Map<string, Buffer[]>();
  private multipartChunkSize: number;
  private storageOrigin: string;

  constructor(options: { multipartChunkSize?: number; storageOrigin?: string } = {}) {
    this.multipartChunkSize = options.multipartChunkSize ?? 1500;
    this.storageOrigin = options.storageOrigin ?? 'https://lfs.test';
  }

  head(repo: string): Commit {
    return this.repos.get(repo)!.commits.at(-1)!;
  }

  paths(repo: string): string[] {
    return [...this.head(repo).files.keys()].sort();
  }

  text(repo: string, path: string): string | undefined {
    return this.head(repo).files.get(path)?.bytes.toString('utf8');
  }

  /** Commits directly on the Hub, like another person or the website would. */
  commit(repo: string, title: string, changes: Record<string, string | Buffer | null>): string {
    const store = this.repos.get(repo)!;
    const files = new Map(store.commits.at(-1)?.files);
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) files.delete(path);
      else files.set(path, this.file(path, Buffer.from(content as Buffer)));
    }
    return this.push(store, title, files);
  }

  createRepo(name: string, isPrivate = false): void {
    const repo: Repo = { private: isPrivate, commits: [] };
    this.repos.set(name, repo);
    this.push(repo, 'initial commit', new Map([['.gitattributes', this.file('.gitattributes', Buffer.from('*.mp3 filter=lfs\n'))]]));
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);
    this.requests.push(`${request.method} ${path}`);
    init?.signal?.throwIfAborted();
    const fault = await this.intercept?.(request.method, path);
    if (fault) return fault;
    if (url.origin === this.storageOrigin && path.startsWith('/lfs/')) return this.storage(request, url);
    if (url.origin !== HUB) throw new TypeError(`Blocked: ${request.method} ${request.url}`);
    return this.hub(request, url, path);
  };

  private file(path: string, bytes: Buffer): StoredFile {
    if (!LFS_EXTENSIONS.test(path)) return { bytes, oid: gitOid(bytes) };
    const lfsOid = hash('sha256', bytes);
    this.lfs.set(lfsOid, bytes);
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${lfsOid}\nsize ${bytes.length}\n`;
    return { bytes, oid: gitOid(Buffer.from(pointer)), lfsOid };
  }

  private push(repo: Repo, title: string, files: Map<string, StoredFile>): string {
    const id = randomBytes(20).toString('hex');
    repo.commits.push({ id, title, date: new Date().toISOString(), files });
    return id;
  }

  private async hub(request: Request, url: URL, path: string): Promise<Response> {
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
    const user = token ? this.tokens.get(token) : undefined;
    if (token && !user) return json({ error: 'Invalid username or password.' }, 401);

    if (path === '/api/whoami-v2') {
      return user
        ? json({ type: 'user', name: user, auth: { accessToken: { role: 'write' } } })
        : json({ error: 'Invalid username or password.' }, 401);
    }
    if (path === '/api/repos/create' || path === '/api/repos/delete') {
      if (!user) return json({ error: 'Unauthorized' }, 401);
      const body = await request.json() as { name: string; organization?: string; private?: boolean };
      const name = `${body.organization ?? user}/${body.name}`;
      if (path.endsWith('delete')) this.repos.delete(name);
      else if (this.repos.has(name)) return json({ error: 'You already created this dataset repo' }, 409);
      else this.createRepo(name, body.private);
      return json({ url: `${HUB}/datasets/${name}`, name, id: name });
    }

    const match = /^\/(?:api\/)?datasets\/([^/]+\/[^/]+?)(?:\.git)?(?:\/([a-z-]+)(?:\/(.*))?)?$/.exec(path);
    const repo = match && this.repos.get(match[1]);
    // Like the real Hub: a private dataset looks missing without a token.
    if (!match || !repo || (repo.private && !user)) {
      return json({ error: 'Repository not found' }, user ? 404 : 401);
    }
    const [, name, action, rest = ''] = match;
    if (!action) return json({ id: name, private: repo.private, sha: repo.commits.at(-1)!.id });

    if (request.method === 'POST' && !user) return json({ error: 'Unauthorized' }, 401);
    if (action === 'preupload') {
      const { files } = await request.json() as { files: Array<{ path: string }> };
      return json({ files: files.map(f => ({ path: f.path, uploadMode: LFS_EXTENSIONS.test(f.path) ? 'lfs' : 'regular' })) });
    }
    if (action === 'info') return this.lfsBatch(await request.json());
    if (action === 'commit') return this.receiveCommit(repo, name, await request.text());

    const [revision, ...segments] = rest.split('/');
    const commit = revision === 'main' ? repo.commits.at(-1)! : repo.commits.find(c => c.id === revision);
    if (!commit) return json({ error: `Invalid rev id: ${revision}` }, 404);
    const target = segments.join('/');
    if (action === 'commits') {
      const upTo = repo.commits.slice(0, repo.commits.indexOf(commit) + 1).reverse();
      const limit = Number(url.searchParams.get('limit') ?? 50);
      return json(upTo.slice(0, limit).map(c => ({ id: c.id, title: c.title, message: '', date: c.date, authors: [] })));
    }
    if (action === 'tree') return this.tree(commit, target, url);
    if (action === 'resolve') return this.resolve(commit, target, request);
    return json({ error: `Not supported by FakeHub: ${path}` }, 501);
  }

  private tree(commit: Commit, folder: string, url: URL): Response {
    const recursive = url.searchParams.get('recursive') === 'true';
    const prefix = folder ? `${folder}/` : '';
    const entries = new Map<string, unknown>();
    for (const [path, file] of commit.files) {
      if (!path.startsWith(prefix)) continue;
      const segments = path.slice(prefix.length).split('/');
      for (let depth = 1; depth < segments.length; depth++) {
        const directory = prefix + segments.slice(0, depth).join('/');
        entries.set(directory, { type: 'directory', oid: hash('sha1', Buffer.from(directory)), size: 0, path: directory });
        if (!recursive) break;
      }
      if (recursive || segments.length === 1) {
        entries.set(path, {
          type: 'file', oid: file.oid, size: file.bytes.length, path,
          ...(file.lfsOid && { lfs: { oid: file.lfsOid, size: file.bytes.length, pointerSize: 130 } }),
        });
      }
    }
    if (folder && entries.size === 0) return json({ error: `${folder} does not exist on "main"` }, 404);
    const start = Number(url.searchParams.get('cursor') ?? 0);
    const sorted = [...entries.keys()].sort().map(key => entries.get(key));
    const next = new URL(url);
    next.searchParams.set('cursor', String(start + TREE_PAGE_SIZE));
    const hasMore = start + TREE_PAGE_SIZE < sorted.length;
    return json(sorted.slice(start, start + TREE_PAGE_SIZE), 200, hasMore ? { link: `<${next.href}>; rel="next"` } : {});
  }

  private resolve(commit: Commit, path: string, request: Request): Response {
    const file = commit.files.get(path);
    if (!file) return new Response('Entry not found', { status: 404 });
    const headers: Record<string, string> = {
      'content-type': LFS_EXTENSIONS.test(path) ? 'audio/mpeg' : 'text/plain; charset=utf-8',
      'accept-ranges': 'bytes',
      etag: `"${file.lfsOid ?? file.oid}"`,
    };
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('range') ?? '');
    let body = file.bytes;
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(range[2] ? Number(range[2]) : body.length - 1, body.length - 1);
      headers['content-range'] = `bytes ${start}-${end}/${body.length}`;
      body = body.subarray(start, end + 1);
    }
    headers['content-length'] = String(body.length);
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(body), { status: range ? 206 : 200, headers });
  }

  private lfsBatch(body: { objects: Array<{ oid: string; size: number }> }): Response {
    return json({
      transfer: 'basic',
      objects: body.objects.map(({ oid, size }) => {
        if (this.lfs.has(oid)) return { oid, size };
        if (size <= this.multipartChunkSize) {
          return { oid, size, actions: { upload: { href: `${this.storageOrigin}/lfs/single/${oid}` } } };
        }
        const count = Math.ceil(size / this.multipartChunkSize);
        const header: Record<string, string> = { chunk_size: String(this.multipartChunkSize) };
        for (let part = 1; part <= count; part++) header[part] = `${this.storageOrigin}/lfs/part/${oid}?n=${part}`;
        return { oid, size, actions: { upload: { href: `${this.storageOrigin}/lfs/complete/${oid}`, header } } };
      }),
    });
  }

  private async storage(request: Request, url: URL): Promise<Response> {
    const [, , kind, oid] = url.pathname.split('/');
    if (kind === 'complete') {
      const bytes = Buffer.concat(this.parts.get(oid) ?? []);
      if (hash('sha256', bytes) !== oid) return json({ error: 'Parts do not match the file' }, 400);
      this.lfs.set(oid, bytes);
      return json({ success: true });
    }
    const bytes = Buffer.from(await request.arrayBuffer());
    this.uploadedLfsBytes += bytes.length;
    if (kind === 'part') {
      const parts = this.parts.get(oid) ?? [];
      parts[Number(url.searchParams.get('n')) - 1] = bytes;
      this.parts.set(oid, parts);
    } else if (hash('sha256', bytes) === oid) this.lfs.set(oid, bytes);
    else return json({ error: 'Hash mismatch' }, 400);
    return new Response(null, { status: 200, headers: { etag: `"${hash('md5', bytes)}"` } });
  }

  private receiveCommit(repo: Repo, name: string, body: string): Response {
    const lines = body.split('\n').map(line => JSON.parse(line) as { key: string; value: any });
    const header = lines.find(line => line.key === 'header')!.value;
    if (header.parentCommit && header.parentCommit !== repo.commits.at(-1)!.id) {
      return json({ error: 'A commit has happened since. Please refresh and try again.' }, 412);
    }
    const files = new Map(repo.commits.at(-1)!.files);
    for (const { key, value } of lines) {
      if (key === 'file') files.set(value.path, this.file(value.path, Buffer.from(value.content, value.encoding ?? 'utf8')));
      if (key === 'deletedFile') files.delete(value.path);
      if (key === 'deletedFolder') {
        for (const path of files.keys()) if (path.startsWith(`${value.path.replace(/\/$/, '')}/`)) files.delete(path);
      }
      if (key === 'lfsFile') {
        const bytes = this.lfs.get(value.oid);
        if (!bytes) return json({ error: `LFS object ${value.oid} was not uploaded` }, 400);
        files.set(value.path, this.file(value.path, bytes));
      }
    }
    const id = this.push(repo, header.summary, files);
    return json({ success: true, commitOid: id, commitUrl: `${HUB}/datasets/${name}/commit/${id}`, hookOutput: '' });
  }
}

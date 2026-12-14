#!/usr/bin/env node
// gitree: grow a tree from a git repo's history and open it in the browser. `gitree --help` lists the options.
// Only reads the repo. The server listens on this machine only, until Ctrl+C.
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEP = '\x1f';
const REC = '\x1e';
const MAX_COMMITS = 5000;  // the newest ones are kept
const PAGE_LINES = 2000;   // diff lines sent per request

const HELP = `gitree：把 git 的歷史長成一棵樹

使用方式：
  gitree                 在 repo 資料夾裡直接執行，瀏覽器會打開，樹開始長
  gitree -r <路徑>       指定倉庫
  gitree --export        不開伺服器，匯出單一 HTML（匯出檔裡沒有 diff）

參數一覽：
  -r, --repo <路徑>      Git 倉庫路徑（預設：當前目錄，會往上找 repo 根目錄）
      --export           匯出模式
  -o, --output <檔名>    匯出檔名（預設：<repo 名>.html，寫在當前目錄）
  -p, --port <埠>        指定埠（預設：自動挑一個空的）
      --no-open          不打開瀏覽器，只印出網址
  -h, --help             顯示說明
  -V, --version          顯示版本
`;
const stop = (why, code = 1) => { console.error(why); process.exit(code); };
const here = dirname(fileURLToPath(import.meta.url));

const opt = { repo: '.', export: false, output: null, port: 0, open: true };
const takes = { '-r': 'repo', '--repo': 'repo', '-o': 'output', '--output': 'output', '-p': 'port', '--port': 'port' };
for (let argv = process.argv.slice(2), i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-h' || a === '--help') { console.log(HELP); process.exit(0); }
  if (a === '-V' || a === '--version') { console.log(`gitree ${JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')).version}`); process.exit(0); }
  if (a === '--export') opt.export = true;
  else if (a === '--no-open') opt.open = false;
  else if (takes[a]) { if (argv[++i] === undefined) stop(`${a} 後面要接一個值。`, 2); opt[takes[a]] = argv[i]; }
  else if (a.startsWith('-')) stop(`不認得的參數 ${a}。用 gitree --help 看參數一覽。`, 2);
  else opt.repo = a;               // 位置參數是 -r 的捷徑
}
opt.port = Number(opt.port);
if (!Number.isInteger(opt.port) || opt.port < 0 || opt.port > 65535) stop('--port 要是 0 到 65535 的整數。', 2);
const where = opt.repo;

// Read-only git, never through a shell. Paths come back unquoted and renames as plain add/delete,
// so a path printed here can be handed back to git as it is.
const gitIn = (dir) => (...args) =>
  execFileSync('git', ['-C', dir, '-c', 'core.quotePath=false', ...args],
    { encoding: 'utf8', maxBuffer: 1 << 29, stdio: ['ignore', 'pipe', 'pipe'] });
const quietly = (run, ...args) => { try { return run(...args).trim(); } catch { return ''; } };

const repo = quietly(gitIn(resolve(where)), 'rev-parse', '--show-toplevel');
if (!repo) stop(`${resolve(where)} 不在 git repo 裡，長不出樹。`);
const git = gitIn(repo);
if (!quietly(git, 'rev-list', '-n', '1', '--all')) stop(`${repo} 還沒有任何提交，長不出樹。`);

const numstat = (text) =>
  [...text.matchAll(/^(\d+|-)\t(\d+|-)\t(.+)$/gm)].map((m) => [m[3], Number(m[1]) || 0, Number(m[2]) || 0]);

function gather() {
  const total = Number(quietly(git, 'rev-list', '--count', '--all'));
  const maxFiles = total > 2000 ? 5 : 12;   // files listed per commit; the rest are only counted

  // Oldest first, parents always before children.
  const commits = git(
    'log', '--all', '--date-order', '--reverse', '--numstat', '--no-renames', `--max-count=${MAX_COMMITS}`,
    `--format=${REC}%H${SEP}%P${SEP}%cI${SEP}%an${SEP}%s${SEP}`,
  )
    .split(REC)
    .slice(1)
    .map((rec) => {
      const [h, p, d, a, s, stat = ''] = rec.split(SEP);
      const files = numstat(stat);
      return {
        h,
        p: p ? p.split(' ') : [],
        d,
        a,
        s,
        c: files.reduce((sum, f) => sum + f[1] + f[2], 0),
        f: files.slice(0, maxFiles),
        m: Math.max(0, files.length - maxFiles),
      };
    });

  const refs = git('for-each-ref', `--format=%(objectname)${SEP}%(*objectname)${SEP}%(refname)`)
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [obj, peeled, name] = line.split(SEP);
      return { h: peeled || obj, name };
    });

  const trunk =
    refs.find((r) => r.name === 'refs/heads/main')?.h ??
    refs.find((r) => r.name === 'refs/heads/master')?.h ??
    (quietly(git, 'rev-parse', '--verify', 'HEAD') || commits.at(-1).h);

  return {
    name: basename(repo),
    trunk,
    total,
    commits,
    tips: refs
      .filter((r) => !r.name.startsWith('refs/tags/') && !r.name.endsWith('/HEAD'))
      .map((r) => ({ h: r.h, name: r.name.replace(/^refs\/(heads|remotes)\//, '') })),
    tags: refs
      .filter((r) => r.name.startsWith('refs/tags/'))
      .map((r) => ({ h: r.h, name: r.name.slice('refs/tags/'.length) })),
  };
}

// tree.html with the data written into its script. The JSON sits inside <script>, so nothing in it may close the tag or end a line.
function page(data) {
  const json = JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/[\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16)}`);
  return readFileSync(join(here, 'tree.html'), 'utf8').replace('/*__DATA__*/null', () => json);
}

const data = gather();
const grown = `${data.name}：${data.commits.length} 次提交${data.total > data.commits.length ? `（共 ${data.total} 次，取最近的）` : ''}`;

if (opt.export) {
  const out = resolve(opt.output ?? `${data.name}.html`);
  writeFileSync(out, page(data));
  console.log(`${grown} → ${out}`);
  process.exit(0);
}

/* What the page may ask while it is open */

class Refused extends Error {}
const known = data.commits.map((c) => c.h);
const html = page({ ...data, live: true });

// A hash the page may ask about: 7 to 40 hex digits naming exactly one commit of this tree.
function commitOf(h) {
  if (!/^[0-9a-f]{7,40}$/.test(h ?? '')) throw new Refused('hash 必須是 7 到 40 位十六進位');
  const found = known.filter((k) => k.startsWith(h));
  if (found.length !== 1) throw new Refused('這棵樹上沒有這個提交');
  return found[0];
}

const filesOf = (h) => numstat(git('show', '--numstat', '--no-renames', '--format=', h));

// A path the page may ask about: one of the files that commit changed, so nothing outside the repo and nothing git would read as an option.
function pathOf(h, path) {
  if (!path || path.startsWith('-') || path.startsWith('/') || /(^|[\\/])\.\.([\\/]|$)|\0|^[A-Za-z]:/.test(path)) throw new Refused('不接受這個路徑');
  if (!filesOf(h).some((f) => f[0] === path)) throw new Refused('這個提交沒有改這個檔案');
  return path;
}

const answers = {
  '/files': (q) => ({ files: filesOf(commitOf(q.get('h'))) }),
  '/diff': (q) => {
    const h = commitOf(q.get('h'));
    const path = pathOf(h, q.get('path'));
    const from = Math.max(0, Math.floor(Number(q.get('from')) || 0));
    const patch = git('show', '--format=', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-p', h, '--', path);
    const at = patch.search(/^@@/m);
    const lines = at < 0 ? [] : patch.slice(at).replace(/\n+$/, '').split('\n');
    return { lines: lines.slice(from, from + PAGE_LINES), more: Math.max(0, lines.length - from - PAGE_LINES), binary: at < 0 };
  },
};

const server = createServer((req, res) => {
  const send = (status, type, body) => {
    res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    res.end(body);
  };
  const say = (status, body) => send(status, 'application/json', JSON.stringify(body));
  const { port } = server.address();
  // Another site's page must not be able to read this repo through the browser.
  if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return say(403, { error: '只接受本機' });
  if (req.method !== 'GET') return say(405, { error: '只接受 GET' });
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname === '/') return send(200, 'text/html', html);
  const answer = answers[url.pathname];
  if (!answer) return say(404, { error: '沒有這個查詢' });
  try { say(200, answer(url.searchParams)); }
  catch (e) { e instanceof Refused ? say(400, { error: e.message }) : say(500, { error: 'git 沒有回答' }); }
});

server.on('error', (e) => stop(e.code === 'EADDRINUSE' ? `埠 ${opt.port} 已經有人在用了。` : e.message));
server.listen(opt.port, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.log(`${grown} → ${url}　（Ctrl+C 結束）`);
  if (!opt.open) return;
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  execFile(cmd, args, () => {});
});

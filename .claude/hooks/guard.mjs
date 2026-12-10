#!/usr/bin/env node
// PreToolUse guard for Bash commands. Backs up "Never" in AGENTS.md; design in docs/process.md §5.
// It matches command patterns, so it is a speed bump against mistakes and injection, not a security boundary.
// Decisions: "deny" blocks, "ask" raises a permission prompt, null leaves the normal permission flow.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const OWN_BRANCH = /^claude\//;
const PROTECTED_BRANCH = /^(main|master)$/;
// A footer line marks agent-written text (AGENTS.md, Trust).
export const FOOTER = /^(?!\s*>).*Generated (by|with) /m;

// Remove heredoc bodies, so text inside them is not read as commands.
export function stripHeredocs(cmd) {
  const lines = cmd.split('\n');
  const out = [];
  const pending = [];
  for (const line of lines) {
    if (pending.length) {
      const { delim, dash } = pending[0];
      if ((dash ? line.replace(/^\t+/, '') : line) === delim) pending.shift();
      continue;
    }
    out.push(line);
    for (const m of line.matchAll(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g)) {
      pending.push({ delim: m[3], dash: m[1] === '-' });
    }
  }
  return out.join('\n');
}

// Split a shell command into simple commands (arrays of words). Handles quotes, escapes,
// ; & | && || newlines, $( ) and backticks. Not a full shell parser.
export function splitCommands(cmd) {
  const src = stripHeredocs(cmd);
  const segments = [];
  let words = [];
  let word = '';
  let inWord = false;
  const endWord = () => { if (inWord) { words.push(word); word = ''; inWord = false; } };
  const endSegment = () => { endWord(); if (words.length) segments.push(words); words = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      word += src.slice(i + 1, j === -1 ? src.length : j); inWord = true;
      i = j === -1 ? src.length : j;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < src.length && src[j] !== '"'; j++) {
        if (src[j] === '\\' && j + 1 < src.length) { word += src[++j]; continue; }
        if (src[j] === '$' && src[j + 1] === '(') {
          const close = src.indexOf(')', j);
          if (close !== -1) segments.push(...splitCommands(src.slice(j + 2, close)));
        }
        word += src[j];
      }
      inWord = true; i = j;
    } else if (c === '\\' && i + 1 < src.length) {
      if (src[i + 1] !== '\n') { word += src[i + 1]; inWord = true; }
      i++;
    } else if (c === '$' && src[i + 1] === '(') {
      endSegment(); i++;
    } else if (c === '`' || c === ')' || c === '(' || c === ';' || c === '\n' || c === '|' || c === '&') {
      endSegment();
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '#' && !inWord) {
      const j = src.indexOf('\n', i);
      i = j === -1 ? src.length : j - 1;
    } else {
      word += c; inWord = true;
    }
  }
  endSegment();
  return segments;
}

const WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'exec', 'xargs', 'nice']);
const KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}']);

// Drop leading VAR=value assignments and wrappers such as sudo or env.
function commandWords(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || KEYWORDS.has(w)) { i++; continue; }
    const base = w.split('/').pop();
    if (WRAPPERS.has(base)) { i++; while (i < words.length && words[i].startsWith('-')) i++; continue; }
    if (base === 'timeout') { i++; while (i < words.length && /^-|^\d/.test(words[i])) i++; continue; }
    break;
  }
  const rest = words.slice(i);
  if (rest.length) rest[0] = rest[0].split('/').pop();
  return rest;
}

const deny = (reason) => ({ decision: 'deny', reason });
const ask = (reason) => ({ decision: 'ask', reason });

function checkGitPush(args, ctx, gitDir) {
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^(-f|--force|--force-with-lease.*|--force-if-includes|--mirror|--all|--tags|--follow-tags|-d|--delete|--prune)$/.test(a)
        || (/^-[a-zA-Z]+$/.test(a) && /[fd]/.test(a.slice(1)))) {
      return deny(`git push ${a} is not allowed (AGENTS.md: Never)`);
    }
    if (a === '--repo' || a === '-o' || a === '--push-option' || a === '--receive-pack' || a === '--exec') { i++; continue; }
    if (a.startsWith('-')) continue;
    positional.push(a);
  }
  const refspecs = positional.slice(1);
  if (!refspecs.length) {
    const branch = ctx.currentBranch(gitDir);
    refspecs.push(branch || '');
  }
  for (const spec of refspecs) {
    if (spec.startsWith('+')) return deny(`force refspec ${spec} is not allowed`);
    if (spec.startsWith(':')) return deny(`deleting a remote branch (${spec}) is not allowed`);
    let dst = spec.includes(':') ? spec.split(':').pop() : spec;
    if (dst === 'HEAD') dst = ctx.currentBranch(gitDir) || 'HEAD';
    if (dst.startsWith('refs/tags/')) return deny('pushing tags is publishing; ask a maintainer (AGENTS.md: Never)');
    dst = dst.replace(/^refs\/heads\//, '');
    if (PROTECTED_BRANCH.test(dst)) return deny(`pushing to ${dst} is not allowed; open a PR`);
    if (!OWN_BRANCH.test(dst)) return deny(`push only to your own claude/* branches, not "${dst}"`);
  }
  return null;
}

function checkGit(args, ctx) {
  let i = 0;
  let gitDir = ctx.cwd;
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '-C') { gitDir = args[i + 1]; i += 2; continue; }
    if (args[i] === '-c') { i += 2; continue; }
    i++;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === 'push') return checkGitPush(rest, ctx, gitDir);
  if (sub === 'config') {
    const readOnly = rest.some((a) => /^(--get|--get-all|--get-regexp|-l|--list)$/.test(a));
    const idx = rest.findIndex((a) => /^user\.(name|email)$/i.test(a));
    if (!readOnly && idx !== -1 && (idx + 1 < rest.length || rest.includes('--unset'))) {
      return deny("don't change git user.name or user.email (AGENTS.md: Commits)");
    }
  }
  return null;
}

// gh api options that take a value.
const GH_API_VALUE_OPTS = new Set(['-X', '--method', '-f', '--raw-field', '-F', '--field', '--input',
  '-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '-p', '--preview', '--cache']);
const GH_API_FIELD_OPTS = new Set(['-f', '--raw-field', '-F', '--field', '--input']);

export function parseGhApi(args) {
  let method = null;
  let endpoint = null;
  const fields = [];
  for (let i = 0; i < args.length; i++) {
    let a = args[i];
    let val;
    const eq = a.match(/^(--[a-z-]+)=(.*)$/s);
    if (eq) { a = eq[1]; val = eq[2]; }
    else if (/^-X./.test(a)) { val = a.slice(2); a = '-X'; }
    if (GH_API_VALUE_OPTS.has(a)) {
      if (val === undefined) val = args[++i];
      if (a === '-X' || a === '--method') method = String(val).toUpperCase();
      if (GH_API_FIELD_OPTS.has(a)) fields.push(String(val));
      continue;
    }
    if (a.startsWith('-')) continue;
    if (endpoint === null) endpoint = a;
  }
  if (!method) method = fields.length ? 'POST' : 'GET';
  endpoint = (endpoint || '').replace(/^https:\/\/api\.github\.com\//, '').replace(/^\//, '').split('?')[0];
  return { method, endpoint, fields };
}

const R = 'repos/[^/]+/[^/]+';
const re = (s) => new RegExp(`^${R}/${s}$`);
const ALLOW_WRITES = [
  ['POST', re('issues')],
  ['POST', re('issues/\\d+/comments')],
  ['POST', re('pulls')],
  ['POST', re('pulls/\\d+/comments')],
  ['POST', re('pulls/\\d+/comments/\\d+/replies')],
  ['POST', re('pulls/\\d+/ccr/(ready_for_review|convert_to_draft)')],
  ['POST', re('pulls/\\d+/ccr/comments/\\d+/resolve')],
  ['POST', re('actions/runs/\\d+/(rerun|rerun-failed-jobs)')],
];
const OWN_ONLY = [
  ['PATCH', re('issues/\\d+'), (e) => e],
  ['PATCH', re('pulls/\\d+'), (e) => e],
  ['PATCH', re('issues/comments/\\d+'), (e) => e],
  ['PATCH', re('pulls/comments/\\d+'), (e) => e],
  ['DELETE', re('issues/comments/\\d+'), (e) => e],
  ['DELETE', re('pulls/comments/\\d+'), (e) => e],
];
const ASK = [
  ['PUT', re('pulls/\\d+/merge'), 'merging needs a maintainer\'s request for this PR in the session (AGENTS.md: Never)'],
  ['PUT', re('pulls/\\d+/ccr/auto_merge'), 'auto-merge needs a maintainer\'s request for this PR in the session'],
  ['POST', re('releases'), 'publishing a release needs a maintainer\'s request in the session'],
];

function checkGhApi(args, ctx) {
  const { method, endpoint, fields } = parseGhApi(args);
  if (method === 'GET' || method === 'HEAD') {
    return endpoint === 'graphql' && fields.length ? deny('GraphQL is not used; use REST') : null;
  }
  if (endpoint === 'graphql') return deny('GraphQL is not used; use REST');
  if (new RegExp(`^${R}/issues/\\d+/labels(/.*)?$`).test(endpoint)) {
    const named = endpoint.split('/labels')[1] || '';
    const all = [named, ...fields].join(' ');
    if (/(^|[=/\s,"\[])ready($|[\s,"\]])/i.test(all)) return deny('only a maintainer adds or removes the ready label');
    return null;
  }
  for (const [m, pat, reason] of ASK) if (m === method && pat.test(endpoint)) return ask(reason);
  for (const [m, pat] of ALLOW_WRITES) if (m === method && pat.test(endpoint)) return null;
  for (const [m, pat] of OWN_ONLY) {
    if (m === method && pat.test(endpoint)) {
      let body;
      try { body = ctx.fetchBody(endpoint); } catch { return deny(`could not read ${endpoint} to check who wrote it`); }
      return FOOTER.test(body || '') ? null : deny("don't edit or delete posts you didn't write (no agent footer found)");
    }
  }
  return deny(`gh api ${method} ${endpoint} is not on the guard's allowlist (docs/process.md §5)`);
}

function checkGh(args, ctx) {
  const sub = args[0];
  if (sub === 'api') return checkGhApi(args.slice(1), ctx);
  if (!sub || sub === '--version' || sub === 'version' || sub === 'help' || sub === '--help') return null;
  if (sub === 'auth' && args[1] === 'status') return null;
  return deny(`gh ${sub} is blocked; use gh api (REST)`);
}

function checkNpm(args) {
  const sub = args.find((a) => !a.startsWith('-'));
  if (sub === 'publish') return ask('publishing needs a maintainer\'s request for this release in the session (AGENTS.md: Never)');
  if (['unpublish', 'deprecate', 'dist-tag', 'owner', 'access', 'team'].includes(sub)) return deny(`npm ${sub} is not allowed`);
  return null;
}

function checkHttp(args) {
  if (!args.some((a) => /(api|uploads)\.github\.com/.test(a))) return null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === '-X' || a === '--request') && !/^(GET|HEAD)$/i.test(args[i + 1] || '')) return deny('use gh api for GitHub writes');
    if (/^-X(?!GET$|HEAD$)./i.test(a) || /^--request=(?!GET$|HEAD$)/i.test(a)) return deny('use gh api for GitHub writes');
    if (/^(-d|--data.*|-F|--form.*|-T|--upload-file|--json|--method=.*|--post-data.*)$/.test(a)) return deny('use gh api for GitHub writes');
  }
  return null;
}

// Drop redirections such as `> out`, `2>/dev/null` or `2>` (from `2>&1`).
function dropRedirects(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    if (/^\d*(>>?|<|&>)$/.test(words[i])) { i++; continue; }
    if (/^\d*(>>?|<|&>)./.test(words[i])) continue;
    out.push(words[i]);
  }
  return out;
}

function checkSegment(words, ctx, depth) {
  const w = commandWords(dropRedirects(words));
  if (!w.length) return null;
  const [cmd, ...args] = w;
  if (['bash', 'sh', 'zsh', 'dash'].includes(cmd)) {
    const i = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
    if (i !== -1 && args[i + 1] !== undefined && depth < 4) return decide(args[i + 1], ctx, depth + 1);
    return null;
  }
  if (cmd === 'eval' && depth < 4) return decide(args.join(' '), ctx, depth + 1);
  if (cmd === 'git') return checkGit(args, ctx);
  if (cmd === 'gh') return checkGh(args, ctx);
  if (['npm', 'pnpm', 'yarn'].includes(cmd)) return checkNpm(args);
  if (['curl', 'wget', 'http', 'https'].includes(cmd)) return checkHttp(args);
  return null;
}

// Returns {decision, reason} or null. Deny wins over ask.
export function decide(command, ctx, depth = 0) {
  let result = null;
  for (const words of splitCommands(command)) {
    const r = checkSegment(words, ctx, depth);
    if (r?.decision === 'deny') return r;
    if (r?.decision === 'ask' && !result) result = r;
  }
  return result;
}

function defaultContext(cwd) {
  return {
    cwd,
    currentBranch: (dir) => {
      try {
        return execFileSync('git', ['-C', dir || cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
      } catch { return ''; }
    },
    fetchBody: (endpoint) => execFileSync('gh', ['api', endpoint, '--jq', '.body // ""'], { encoding: 'utf8' }),
  };
}

function main() {
  let decision;
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    if (input.tool_name !== 'Bash') return;
    decision = decide(String(input.tool_input?.command ?? ''), defaultContext(input.cwd || process.cwd()));
  } catch (err) {
    decision = deny(`guard error, failing closed: ${err.message}`);
  }
  if (!decision) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision.decision,
      permissionDecisionReason: `guard: ${decision.reason}`,
    },
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

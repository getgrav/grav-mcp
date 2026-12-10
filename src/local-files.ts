import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolInputError } from './tools/helpers.js';

/**
 * Reading local files for the media upload tools (`file_path`).
 *
 * An agent can hand the server a path instead of base64, so a picture attached
 * in a chat client (which saves it to disk) uploads without its bytes passing
 * through the model. Only works where grav-mcp runs on the same machine as the
 * file (stdio). The Grav site itself can be anywhere.
 *
 * The path comes from the model, so a prompt-injected agent could aim it at
 * ~/.ssh or a .env and publish it as page media, which is public. Three gates:
 * the real path must sit inside one of the upload roots, no part of it below
 * the root may be hidden (a dot name), and the extension must be a media type.
 */

/** Extensions a local file may have: images, video, audio and PDF. */
export const UPLOADABLE_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'svg',
  'mp4', 'webm', 'mov', 'm4v',
  'mp3', 'm4a', 'ogg', 'wav', 'flac',
  'pdf',
]);

/** Larger files are refused before reading; the site's own PHP limits are usually far lower. */
export const MAX_LOCAL_FILE_BYTES = 256 * 1024 * 1024;

/**
 * Folders used when no --upload-root is given: where chat clients save
 * attachments, the usual places people keep pictures, and the working directory
 * unless that's the home folder or the filesystem root (too broad).
 */
export function defaultUploadRoots(cwd: string = process.cwd(), home: string = os.homedir()): string[] {
  const roots = [
    path.join(home, '.t3', 'userdata', 'attachments'),
    path.join(home, 'Desktop'),
    path.join(home, 'Downloads'),
    path.join(home, 'Pictures'),
  ];
  const resolvedCwd = path.resolve(cwd);
  if (resolvedCwd !== path.resolve(home) && resolvedCwd !== path.parse(resolvedCwd).root) {
    roots.push(resolvedCwd);
  }
  return roots;
}

/**
 * Parses --upload-root / GRAV_MCP_UPLOAD_ROOTS. `none` turns file_path off,
 * an empty value means the defaults. Several folders are separated with the
 * platform's path delimiter (`:` on macOS/Linux, `;` on Windows).
 */
export function parseUploadRoots(values: string[]): string[] {
  const parts = values
    .flatMap((v) => v.split(path.delimiter))
    .map((v) => v.trim())
    .filter(Boolean);
  if (!parts.length) return defaultUploadRoots();
  if (parts.includes('none')) return [];
  return parts.map((p) => path.resolve(expandHome(p)));
}

export interface LocalUpload {
  filename: string;
  content: Buffer;
}

/**
 * Reads a local file for upload after checking it against the upload roots.
 * `filename` is the name the file gets on the site; it defaults to the file's
 * own name and must keep the same extension.
 */
export async function readLocalUpload(
  filePath: string,
  roots: string[],
  filename?: string,
): Promise<LocalUpload> {
  if (!roots.length) {
    throw new ToolInputError(
      'file_path is turned off on this server (it only works when grav-mcp runs on the same machine as the file, with --upload-root set to anything but "none"). Call request_media_upload for the page instead and give the user the link it returns, so they can upload the file there. Use content_base64 only if a tool can encode the file for you; never type base64 out by hand.',
    );
  }

  const requested = path.resolve(expandHome(filePath));
  let real: string;
  try {
    real = await fs.realpath(requested);
  } catch {
    throw new ToolInputError(`No file at "${filePath}" on the machine grav-mcp runs on.`);
  }

  const root = await findRoot(real, roots);
  if (!root) {
    throw new ToolInputError(
      `"${filePath}" is outside the folders grav-mcp may upload from (${roots.join(', ')}). Add its folder with --upload-root or GRAV_MCP_UPLOAD_ROOTS.`,
    );
  }
  if (path.relative(root, real).split(path.sep).some((part) => part.startsWith('.'))) {
    throw new ToolInputError(`"${filePath}" is a hidden file or inside a hidden folder, so it can't be uploaded.`);
  }

  const ext = extensionOf(real);
  if (!UPLOADABLE_EXTENSIONS.has(ext)) {
    throw new ToolInputError(
      `"${filePath}" isn't a media file. file_path accepts ${[...UPLOADABLE_EXTENSIONS].join(', ')}.`,
    );
  }

  const stat = await fs.stat(real);
  if (!stat.isFile()) {
    throw new ToolInputError(`"${filePath}" is not a file.`);
  }
  if (stat.size > MAX_LOCAL_FILE_BYTES) {
    throw new ToolInputError(`"${filePath}" is ${Math.round(stat.size / 1048576)} MB, over the ${MAX_LOCAL_FILE_BYTES / 1048576} MB limit.`);
  }

  return {
    filename: uploadName(filename, path.basename(real), ext),
    content: await fs.readFile(real),
  };
}

/** The name on the site: the given name (extension added if missing) or the file's own. */
function uploadName(given: string | undefined, own: string, ext: string): string {
  const name = given?.trim();
  if (!name) return own;
  const givenExt = extensionOf(name);
  if (!givenExt || !UPLOADABLE_EXTENSIONS.has(givenExt)) return `${name}.${ext}`;
  if (givenExt !== ext && !(isJpeg(givenExt) && isJpeg(ext))) {
    throw new ToolInputError(`filename "${name}" has a different extension than the file (.${ext}). Keep .${ext}, or leave filename out.`);
  }
  return name;
}

async function findRoot(real: string, roots: string[]): Promise<string | null> {
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = await fs.realpath(root);
    } catch {
      continue;
    }
    const rel = path.relative(realRoot, real);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return realRoot;
  }
  return null;
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function extensionOf(name: string): string {
  const ext = path.extname(name).slice(1).toLowerCase();
  return ext;
}

function isJpeg(ext: string): boolean {
  return ext === 'jpg' || ext === 'jpeg';
}

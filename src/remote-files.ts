import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import type { LookupFunction } from 'node:net';
import { ToolInputError } from './tools/helpers.js';

/**
 * Downloading a file a chat client hands a tool by URL, such as the
 * `download_url` ChatGPT puts in a file argument (`openai/fileParams`).
 *
 * The URL arrives in tool arguments, so the model could be talked into any
 * address. Only https on port 443 is fetched, every address a host name
 * resolves to is checked at connect time (so a DNS answer that changes between
 * check and connect can't reach an internal service), redirects are followed
 * at most three times with the same checks, and the body is capped.
 */

export interface DownloadedFile {
  content: Buffer;
  contentType: string | null;
}

const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 60_000;

export async function downloadPublicFile(url: string, maxBytes: number): Promise<DownloadedFile> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const target = checkUrl(current);
    const result = await get(target, maxBytes);
    if ('redirect' in result) {
      current = new URL(result.redirect, target).toString();
      continue;
    }
    return result;
  }
  throw new ToolInputError('The file link redirected too many times.');
}

function checkUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ToolInputError('The file link is not a valid URL.');
  }
  if (url.protocol !== 'https:' || (url.port !== '' && url.port !== '443')) {
    throw new ToolInputError('Only https file links can be downloaded.');
  }
  if (url.username || url.password) {
    throw new ToolInputError('File links with credentials in them are not downloaded.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) {
    throw new ToolInputError('The file link points at a private address.');
  }
  return url;
}

/** Resolves like dns.lookup, but refuses any answer that isn't a public address. */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0);
    const list = addresses as dns.LookupAddress[];
    const blocked = list.find((a) => !isPublicAddress(a.address));
    if (!list.length || blocked) {
      return callback(new ToolInputError('The file link points at a private address.') as NodeJS.ErrnoException, '', 0);
    }
    if ((options as dns.LookupOptions).all) {
      return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    }
    callback(null, list[0].address, list[0].family);
  });
};

function get(url: URL, maxBytes: number): Promise<DownloadedFile | { redirect: string }> {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { lookup: publicLookup, timeout: TIMEOUT_MS }, (response) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        resolve({ redirect: response.headers.location });
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new ToolInputError(status === 401 || status === 403
          ? `The file link answered ${status}: it needs the chat app's own login, so this server can't download it.`
          : `The file link answered ${status}; it may have expired.`));
        return;
      }
      const declared = Number(response.headers['content-length'] ?? 0);
      if (declared > maxBytes) {
        response.destroy();
        reject(tooLarge(maxBytes));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          response.destroy();
          reject(tooLarge(maxBytes));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({
        content: Buffer.concat(chunks),
        contentType: response.headers['content-type']?.split(';')[0].trim() || null,
      }));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new ToolInputError('Downloading the file took too long.')));
    request.on('error', (error) => reject(
      error instanceof ToolInputError ? error : new ToolInputError(`The file could not be downloaded: ${error.message}`),
    ));
  });
}

function tooLarge(maxBytes: number): ToolInputError {
  return new ToolInputError(`The file is larger than ${Math.round(maxBytes / 1048576)} MB.`);
}

/** True for addresses on the public internet: not loopback, private, link-local, CGNAT, multicast or reserved. */
export function isPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0)
      || (a === 198 && (b === 18 || b === 19))
    );
  }
  if (net.isIPv6(address)) {
    const lower = address.toLowerCase();
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPublicAddress(mapped[1]);
    if (lower.startsWith('::ffff:') || lower.startsWith('64:ff9b:')) return false;
    if (lower === '::' || lower === '::1') return false;
    const first = parseInt(lower.split(':')[0] || '0', 16);
    // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return false;
    return true;
  }
  return false;
}

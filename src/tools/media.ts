import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { GravClient } from '../client/grav-client.js';
import type { MediaItem } from '../types/grav-api.js';
import type { ServerConfig } from '../server.js';
import { readLocalUpload, UPLOADABLE_EXTENSIONS, MAX_LOCAL_FILE_BYTES } from '../local-files.js';
import { downloadPublicFile } from '../remote-files.js';
import { handleToolCall, toolResult, buildQuery, addPaginationInfo, ToolInputError } from './helpers.js';

const uploadFileSchema = z.object({
  file_path: z.string().optional().describe(
    'Path to the file on the machine grav-mcp runs on, e.g. an image attached in chat that the client saved to disk. Preferred over content_base64: the file is read and sent by the server, so its bytes never pass through the conversation. Images, video, audio and PDF only, from the folders the server allows (--upload-root)',
  ),
  content_base64: z.string().optional().describe('Base64-encoded file content, for small files with no path on disk. Give file_path or content_base64, not both'),
  filename: z.string().optional().describe(
    'Name for the file on the site, e.g. "hero.webp". Required with content_base64. With file_path it defaults to the file\'s own name, so pass a readable one when that name is a generated id',
  ),
  content_type: z.string().optional().describe('MIME type (detected from the extension if omitted)'),
});

type UploadFileArg = z.infer<typeof uploadFileSchema>;

/** Turns the tool's file entries into upload parts, reading file_path entries from disk. */
async function resolveUploadFiles(files: UploadFileArg[], uploadRoots: string[]) {
  return Promise.all(files.map(async (f, i) => {
    if (f.file_path && f.content_base64) {
      throw new ToolInputError(`files[${i}]: give file_path or content_base64, not both.`);
    }
    let filename: string;
    let content: Buffer;
    if (f.file_path) {
      ({ filename, content } = await readLocalUpload(f.file_path, uploadRoots, f.filename));
    } else if (f.content_base64) {
      if (!f.filename) throw new ToolInputError(`files[${i}]: filename is required with content_base64.`);
      filename = f.filename;
      content = Buffer.from(f.content_base64, 'base64');
    } else {
      throw new ToolInputError(`files[${i}]: give file_path or content_base64.`);
    }
    return { filename, content, contentType: f.content_type || guessMimeType(filename) };
  }));
}

export function registerMediaTools(
  server: McpServer,
  client: GravClient,
  ensureInit: () => Promise<void>,
  config?: Pick<ServerConfig, 'uploadRoots'>,
): void {
  const uploadRoots = config?.uploadRoots ?? [];

  // @api GET /pages/{route}/media
  server.registerTool('list_page_media', {
    title: 'List Page Media',
    description:
      'List all media files attached to a specific page including filename, type, size, dimensions, and thumbnail URLs. [Requires: api.media.read]',
    inputSchema: {
      route: z.string().describe('Page route (e.g. "/blog/my-post")'),
    },
    annotations: { readOnlyHint: true },
  }, async (args) => handleToolCall(ensureInit, async () => {
    client.checkPermission('api.media.read');
    const route = args.route.replace(/^\/+/, '');
    const response = await client.get<MediaItem[]>(`/pages/${route}/media`);
    return toolResult(response.data);
  }));

  // @api POST /pages/{route}/media
  server.registerTool('upload_page_media', {
    title: 'Upload Page Media',
    description:
      'Upload media files to a page, e.g. an image attached in chat for a blog post. Give each file as file_path (a file on disk, preferred) or content_base64. The page must exist; reference an uploaded image in its content as ![Alt text](filename). [Requires: api.media.write]',
    inputSchema: {
      route: z.string().describe('Page route to upload media to'),
      files: z.array(uploadFileSchema).min(1).describe('Files to upload'),
    },
    annotations: { readOnlyHint: false },
  }, async (args) => handleToolCall(ensureInit, async () => {
    client.checkPermission('api.media.write');
    const route = args.route.replace(/^\/+/, '');
    const files = await resolveUploadFiles(args.files, uploadRoots);
    const response = await client.uploadFile<MediaItem[]>(`/pages/${route}/media`, files);
    return toolResult(response.data);
  }));

  // @api POST /upload-links
  server.registerTool('request_media_upload', {
    title: 'Request Media Upload Link',
    description:
      'Get a link where the user can add files to a page themselves, in their browser. Use this when the user attached or mentioned an image (or video, audio, PDF) for a page and you have no file path on this machine to give upload_page_media: an attachment in a chat is only visible to you as a picture, and you cannot turn it into base64. Show the user the link, ask them to drop the file there and tell you when it is done, then call list_page_media to get the file name and reference it in the content as ![Alt text](filename). The link expires after about 15 minutes. [Requires: api.media.write]',
    inputSchema: {
      route: z.string().describe('Route of the page the files are for (e.g. "/blog/my-post"). Create the page first if it does not exist yet'),
      max_files: z.number().int().min(1).max(10).optional().describe('How many files the link accepts (default 10)'),
    },
    annotations: { readOnlyHint: false },
  }, async (args) => handleToolCall(ensureInit, async () => {
    client.checkPermission('api.media.write');
    const response = await client.post<{
      url: string; route: string; expires_at: string; max_files: number; accepts: string[]; max_file_size: number;
    }>('/upload-links', { route: args.route, max_files: args.max_files });
    const link = response.data;
    return toolResult({
      ...link,
      next_steps: `Give the user this link: ${link.url} . Ask them to open it, drop or paste the file(s), and tell you when they're done. Then call list_page_media for "${link.route}" to see the stored file names. The link expires at ${link.expires_at}.`,
    });
  }));

  // @api POST /pages/{route}/media (file downloaded from the chat client first)
  server.registerTool('upload_chat_attachment', {
    title: 'Upload Chat Attachment',
    description:
      'Upload a file the user attached in this chat to a page, for chat clients that pass attachments to tools (ChatGPT). Put the attachment in `file`; the server downloads it and adds it to the page media. Images, video, audio and PDF only. If this client cannot pass the file, use request_media_upload instead. Reference an uploaded image in the content as ![Alt text](filename). [Requires: api.media.write]',
    inputSchema: {
      route: z.string().describe('Page route to upload the file to'),
      file: z.object({
        download_url: z.string().describe('Temporary download URL of the attached file'),
        file_id: z.string().describe('The chat client\'s id for the file'),
        mime_type: z.string().optional().describe('MIME type of the file'),
        file_name: z.string().optional().describe('Original file name'),
      }).describe('The attached file, as the chat client provides it'),
      filename: z.string().optional().describe('Name for the file on the site, e.g. "hero.jpg". Defaults to the attachment\'s own name'),
    },
    annotations: { readOnlyHint: false },
    _meta: { 'openai/fileParams': ['file'] },
  }, async (args) => handleToolCall(ensureInit, async () => {
    client.checkPermission('api.media.write');
    const route = args.route.replace(/^\/+/, '');
    let downloaded;
    try {
      downloaded = await downloadPublicFile(args.file.download_url, MAX_LOCAL_FILE_BYTES);
    } catch (error) {
      if (error instanceof ToolInputError) {
        throw new ToolInputError(`${error.message} Call request_media_upload for this page instead and give the user the link it returns, so they can upload the file there.`);
      }
      throw error;
    }
    const contentType = args.file.mime_type || downloaded.contentType || undefined;
    const filename = attachmentName(args.filename || args.file.file_name, contentType);
    const response = await client.uploadFile<MediaItem[]>(`/pages/${route}/media`, [{
      filename,
      content: downloaded.content,
      contentType: guessMimeType(filename),
    }]);
    return toolResult({ uploaded: filename, media: response.data });
  }));

  // @api DELETE /pages/{route}/media/{filename}
  server.registerTool('delete_page_media', {
    title: 'Delete Page Media',
    description:
      'Delete a specific media file from a page. [Requires: api.media.write]',
    inputSchema: {
      route: z.string().describe('Page route'),
      filename: z.string().describe('Filename to delete (e.g. "photo.jpg")'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (args) => handleToolCall(ensureInit, async () => {
    client.checkPermission('api.media.write');
    const route = args.route.replace(/^\/+/, '');
    await client.delete(`/pages/${route}/media/${args.filename}`);
    return toolResult({ success: true, message: `Deleted "${args.filename}" from "${args.route}".` });
  }));

  // @api GET /media
  server.registerTool('list_site_media', {
    title: 'List Site Media',
    description:
      'Browse site-level media files with folder navigation, search, and type filtering. [Requires: api.media.read]',
    inputSchema: {
      path: z.string().optional().describe('Subfolder path to browse (e.g. "images/2024")'),
      search: z.string().optional().describe('Search files by name'),
      type: z.enum(['image', 'video', 'audio', 'document']).optional().describe('Filter by file type'),
      page: z.number().int().min(1).optional().describe('Page number'),
      per_page: z.number().int().min(1).max(100).optional().describe('Items per page'),
    },
    annotations: { readOnlyHint: true },
  }, async (args) => handleToolCall(ensureInit, async () => {
    client.checkPermission('api.media.read');
    const query = buildQuery({
      path: args.path,
      search: args.search,
      type: args.type,
      page: args.page ?? 1,
      per_page: args.per_page ?? 50,
    });
    const response = await client.get<unknown>('/media', query);
    return toolResult(addPaginationInfo(response.data, response.meta));
  }));

  // @api POST /media
  server.registerTool('upload_site_media', {
    title: 'Upload Site Media',
    description:
      'Upload files to the site-level media folder. Give each file as file_path (a file on disk, preferred) or content_base64. Optionally specify a subfolder path. [Requires: api.media.write]',
    inputSchema: {
      files: z.array(uploadFileSchema).min(1).describe('Files to upload'),
      path: z.string().optional().describe('Subfolder to upload to'),
    },
    annotations: { readOnlyHint: false },
  }, async (args) => handleToolCall(ensureInit, async () => {
    client.checkPermission('api.media.write');
    const files = await resolveUploadFiles(args.files, uploadRoots);
    const query = buildQuery({ path: args.path });
    const response = await client.uploadFile<unknown>('/media', files, { query });
    return toolResult(response.data);
  }));

  // @api DELETE /media/{filename}
  server.registerTool('delete_site_media', {
    title: 'Delete Site Media',
    description:
      'Delete a file from site-level media. Provide the full relative path including filename. [Requires: api.media.write]',
    inputSchema: {
      path: z.string().describe('Relative path to file (e.g. "images/photo.jpg")'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (args) => handleToolCall(ensureInit, async () => {
    client.checkPermission('api.media.write');
    await client.delete(`/media/${args.path}`);
    return toolResult({ success: true, message: `Deleted "${args.path}".` });
  }));

  // @api POST /media/folders
  server.registerTool('create_media_folder', {
    title: 'Create Media Folder',
    description:
      'Create a new subfolder in the site media directory. [Requires: api.media.write]',
    inputSchema: {
      path: z.string().describe('Folder path to create (e.g. "images/2024")'),
    },
    annotations: { readOnlyHint: false },
  }, async (args) => handleToolCall(ensureInit, async () => {
    client.checkPermission('api.media.write');
    const response = await client.post<unknown>('/media/folders', { path: args.path });
    return toolResult(response.data);
  }));

  // @api POST /media/folders/rename
  // @api DELETE /media/folders/{path}
  server.registerTool('manage_media_folder', {
    title: 'Manage Media Folder',
    description:
      'Rename or delete a media folder. For rename, provide both the current path and the new path. [Requires: api.media.write]',
    inputSchema: {
      action: z.enum(['rename', 'delete']).describe('Action to perform'),
      path: z.string().describe('Current folder path'),
      new_path: z.string().optional().describe('New folder path (required for rename)'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (args) => handleToolCall(ensureInit, async () => {
    client.checkPermission('api.media.write');
    if (args.action === 'rename') {
      if (!args.new_path) {
        return toolResult({ error: 'new_path is required for rename action' });
      }
      const response = await client.post<unknown>('/media/folders/rename', {
        path: args.path,
        new_path: args.new_path,
      });
      return toolResult(response.data);
    } else {
      await client.delete(`/media/folders/${args.path}`);
      return toolResult({ success: true, message: `Folder "${args.path}" deleted.` });
    }
  }));
}

/**
 * The name an attachment is stored under: the given name, with an extension
 * from its MIME type when it has none (ChatGPT may name a pasted image
 * "image"). Only media extensions are accepted.
 */
function attachmentName(name: string | undefined, contentType: string | undefined): string {
  const base = (name || 'attachment').trim().split(/[\\/]/).pop() || 'attachment';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  if (UPLOADABLE_EXTENSIONS.has(ext)) return base;
  const fromType = Object.entries(MIME_TYPES).find(([e, t]) => t === contentType && UPLOADABLE_EXTENSIONS.has(e))?.[0];
  if (!fromType) {
    throw new ToolInputError(`"${base}" isn't an image, video, audio file or PDF, so it wasn't uploaded.`);
  }
  return `${dot > 0 ? base.slice(0, dot) : base}.${fromType}`;
}

function guessMimeType(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase();
  return MIME_TYPES[ext || ''] || 'application/octet-stream';
}

const MIME_TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', ico: 'image/x-icon',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac',
  pdf: 'application/pdf', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  json: 'application/json', xml: 'application/xml',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
  html: 'text/html', css: 'text/css', js: 'application/javascript',
};

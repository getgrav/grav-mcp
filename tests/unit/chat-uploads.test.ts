import { describe, it, expect, beforeAll, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mockServer } from '../mocks/handlers.js';
import { GravClient } from '../../src/client/grav-client.js';
import { registerMediaTools } from '../../src/tools/media.js';
import { downloadPublicFile, isPublicAddress, publicLookup } from '../../src/remote-files.js';
import { ToolInputError } from '../../src/tools/helpers.js';

const WEBP = Buffer.from('RIFF0000WEBPVP8 ', 'ascii');

vi.mock('../../src/remote-files.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/remote-files.js')>();
  return {
    ...actual,
    downloadPublicFile: vi.fn(async (url: string, maxBytes: number) => (
      url.startsWith('https://files.example.test/')
        ? { content: WEBP, contentType: 'image/webp' }
        : actual.downloadPublicFile(url, maxBytes)
    )),
  };
});

describe('chat uploads', () => {
  let server: McpServer;
  let client: GravClient;

  beforeAll(() => {
    client = new GravClient({ baseUrl: 'http://test.local/api', apiKey: 'grav_test' });
    server = new McpServer({ name: 'test', version: '0.0.1' });
    registerMediaTools(server, client, async () => { await client.initialize(); });
  });

  function tool(name: string): any {
    return ((server as any)._registeredTools as Record<string, any>)[name];
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<any> {
    return tool(name).handler(args, {});
  }

  describe('request_media_upload', () => {
    it('asks the API for a link and tells the model what to do with it', async () => {
      let body: unknown;
      mockServer.use(
        http.post('http://test.local/api/v1/upload-links', async ({ request }) => {
          body = await request.json();
          return HttpResponse.json({ data: {
            url: 'https://site.test/api/v1/upload-links/abc', route: '/blog/post',
            expires_at: '2026-12-10T18:31:16+00:00', max_files: 2, accepts: ['webp'], max_file_size: 1024,
          } }, { status: 201 });
        }),
      );
      const result = await callTool('request_media_upload', { route: '/blog/post', max_files: 2 });
      expect(result.isError).toBeUndefined();
      expect(body).toEqual({ route: '/blog/post', max_files: 2 });
      const data = JSON.parse(result.content[0].text);
      expect(data.url).toBe('https://site.test/api/v1/upload-links/abc');
      expect(data.next_steps).toContain('https://site.test/api/v1/upload-links/abc');
      expect(data.next_steps).toContain('list_page_media');
    });
  });

  describe('upload_chat_attachment', () => {
    it('declares its file argument to ChatGPT', () => {
      expect(tool('upload_chat_attachment')._meta).toEqual({ 'openai/fileParams': ['file'] });
    });

    it('downloads the attachment and uploads it to the page', async () => {
      let sent: File | null = null;
      mockServer.use(
        http.post('http://test.local/api/v1/pages/blog/post/media', async ({ request }) => {
          const form = await request.formData();
          sent = [...form.values()].find((v): v is File => v instanceof File) ?? null;
          return HttpResponse.json({ data: [{ filename: 'image.webp' }] }, { status: 201 });
        }),
      );
      const result = await callTool('upload_chat_attachment', {
        route: '/blog/post',
        file: { download_url: 'https://files.example.test/x', file_id: 'file_1', mime_type: 'image/webp', file_name: 'image' },
      });
      expect(result.isError).toBeUndefined();
      expect(vi.mocked(downloadPublicFile)).toHaveBeenCalledWith('https://files.example.test/x', expect.any(Number));
      expect(sent!.name).toBe('image.webp');
      expect(sent!.type).toBe('image/webp');
      expect(Buffer.from(await sent!.arrayBuffer()).equals(WEBP)).toBe(true);
      expect(JSON.parse(result.content[0].text).uploaded).toBe('image.webp');
    });

    it('refuses attachments that are not media', async () => {
      const result = await callTool('upload_chat_attachment', {
        route: '/blog/post',
        file: { download_url: 'https://files.example.test/x', file_id: 'file_1', mime_type: 'text/html', file_name: 'page.html' },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/isn't an image, video, audio file or PDF/);
    });

    it('refuses links that are not public https', async () => {
      for (const url of ['http://files.example.test/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://user:pw@example.com/x', 'https://example.com:8443/x']) {
        const result = await callTool('upload_chat_attachment', {
          route: '/blog/post',
          file: { download_url: url, file_id: 'f', mime_type: 'image/png', file_name: 'a.png' },
        });
        expect(result.isError, url).toBe(true);
        expect(result.content[0].text, url).toMatch(/https|private address|credentials/);
      }
    });

    it('points the model to request_media_upload when the link needs a login', async () => {
      vi.mocked(downloadPublicFile).mockRejectedValueOnce(new ToolInputError(
        "The file link answered 401: it needs the chat app's own login, so this server can't download it.",
      ));
      const result = await callTool('upload_chat_attachment', {
        route: '/blog/post',
        file: { download_url: 'https://chatgpt.com/api/library/files/x/download', file_id: 'f', mime_type: 'image/webp' },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('401');
      expect(result.content[0].text).toContain('request_media_upload');
    });
  });

  describe('publicLookup', () => {
    it('refuses a host name that resolves to a private address', async () => {
      const error = await new Promise<Error | null>((resolve) => {
        publicLookup('localhost', {}, (err) => resolve(err));
      });
      expect(error?.message).toMatch(/private address/);
    });
  });

  describe('isPublicAddress', () => {
    it.each([
      ['93.184.216.34', true], ['2606:4700::1111', true],
      ['127.0.0.1', false], ['10.1.2.3', false], ['172.16.0.1', false], ['192.168.1.1', false],
      ['169.254.169.254', false], ['100.64.0.1', false], ['0.0.0.0', false], ['224.0.0.1', false],
      ['::1', false], ['fd00::1', false], ['fe80::1', false], ['::ffff:127.0.0.1', false], ['::ffff:7f00:1', false],
    ])('%s → %s', (address, expected) => {
      expect(isPublicAddress(address)).toBe(expected);
    });
  });
});

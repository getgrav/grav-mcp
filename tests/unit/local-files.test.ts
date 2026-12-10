import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { http, HttpResponse } from 'msw';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mockServer } from '../mocks/handlers.js';
import { GravClient } from '../../src/client/grav-client.js';
import { registerMediaTools } from '../../src/tools/media.js';
import { defaultUploadRoots, parseUploadRoots, readLocalUpload } from '../../src/local-files.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

describe('local file uploads (file_path)', () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeAll(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'grav-mcp-files-')));
    root = path.join(base, 'attachments');
    outside = path.join(base, 'secrets');
    await fs.mkdir(path.join(root, '.hidden'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(root, '0b1c-uuid.webp'), PNG);
    await fs.writeFile(path.join(root, 'notes.txt'), 'hello');
    await fs.writeFile(path.join(root, '.secret.png'), PNG);
    await fs.writeFile(path.join(root, '.hidden', 'a.png'), PNG);
    await fs.writeFile(path.join(outside, 'key.png'), PNG);
    await fs.symlink(path.join(outside, 'key.png'), path.join(root, 'link.png'));
  });

  afterAll(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  describe('readLocalUpload', () => {
    it('reads a media file inside a root, keeping its own name by default', async () => {
      const file = await readLocalUpload(path.join(root, '0b1c-uuid.webp'), [root]);
      expect(file.filename).toBe('0b1c-uuid.webp');
      expect(file.content.equals(PNG)).toBe(true);
    });

    it('uses the given filename, adding the extension when it has none', async () => {
      const p = path.join(root, '0b1c-uuid.webp');
      expect((await readLocalUpload(p, [root], 'hero.webp')).filename).toBe('hero.webp');
      expect((await readLocalUpload(p, [root], 'hero')).filename).toBe('hero.webp');
    });

    it('refuses a filename with a different extension', async () => {
      await expect(readLocalUpload(path.join(root, '0b1c-uuid.webp'), [root], 'hero.jpg'))
        .rejects.toThrow(/different extension/);
    });

    it('refuses files outside every root', async () => {
      await expect(readLocalUpload(path.join(outside, 'key.png'), [root])).rejects.toThrow(/outside the folders/);
    });

    it('refuses a symlink that leads out of the root', async () => {
      await expect(readLocalUpload(path.join(root, 'link.png'), [root])).rejects.toThrow(/outside the folders/);
    });

    it('refuses ../ escapes', async () => {
      await expect(readLocalUpload(path.join(root, '..', 'secrets', 'key.png'), [root])).rejects.toThrow(/outside the folders/);
    });

    it('refuses hidden files and files in hidden folders', async () => {
      await expect(readLocalUpload(path.join(root, '.secret.png'), [root])).rejects.toThrow(/hidden/);
      await expect(readLocalUpload(path.join(root, '.hidden', 'a.png'), [root])).rejects.toThrow(/hidden/);
    });

    it('refuses files that are not media', async () => {
      await expect(readLocalUpload(path.join(root, 'notes.txt'), [root])).rejects.toThrow(/isn't a media file/);
    });

    it('refuses everything when no roots are set', async () => {
      await expect(readLocalUpload(path.join(root, '0b1c-uuid.webp'), [])).rejects.toThrow(/turned off.*request_media_upload/);
    });

    it('reports a missing file', async () => {
      await expect(readLocalUpload(path.join(root, 'nope.png'), [root])).rejects.toThrow(/No file at/);
    });
  });

  describe('upload roots', () => {
    it('uses the defaults when nothing is given, and none turns it off', () => {
      expect(parseUploadRoots([''])).toEqual(defaultUploadRoots());
      expect(parseUploadRoots(['none'])).toEqual([]);
    });

    it('splits on the path delimiter and resolves each folder', () => {
      expect(parseUploadRoots([`/a${path.delimiter}/b`, '/c'])).toEqual(
        [path.resolve('/a'), path.resolve('/b'), path.resolve('/c')],
      );
    });

    it('leaves the working directory out when it is home or the filesystem root', () => {
      expect(defaultUploadRoots('/home/x', '/home/x')).not.toContain(path.resolve('/home/x'));
      expect(defaultUploadRoots('/', '/home/x')).not.toContain(path.resolve('/'));
      expect(defaultUploadRoots('/home/x/site', '/home/x')).toContain(path.resolve('/home/x/site'));
    });
  });

  describe('upload_page_media with file_path', () => {
    let server: McpServer;
    let client: GravClient;

    beforeAll(() => {
      client = new GravClient({ baseUrl: 'http://test.local/api', apiKey: 'grav_test' });
      server = new McpServer({ name: 'test', version: '0.0.1' });
      registerMediaTools(server, client, async () => { await client.initialize(); }, { uploadRoots: [root] });
    });

    async function callTool(name: string, args: Record<string, unknown>): Promise<any> {
      const tool = ((server as any)._registeredTools as Record<string, any>)[name];
      return tool.handler(args, {});
    }

    it('sends the file from disk as multipart under the given name', async () => {
      let sent: File | null = null;
      mockServer.use(
        http.post('http://test.local/api/v1/pages/blog/hello-world/media', async ({ request }) => {
          const form = await request.formData();
          sent = [...form.values()].find((v): v is File => v instanceof File) ?? null;
          return HttpResponse.json({ data: [{ filename: 'hero.webp', type: 'image' }] });
        }),
      );
      const result = await callTool('upload_page_media', {
        route: '/blog/hello-world',
        files: [{ file_path: path.join(root, '0b1c-uuid.webp'), filename: 'hero.webp' }],
      });
      expect(result.isError).toBeUndefined();
      expect(sent).not.toBeNull();
      expect(sent!.name).toBe('hero.webp');
      expect(sent!.type).toBe('image/webp');
      expect(Buffer.from(await sent!.arrayBuffer()).equals(PNG)).toBe(true);
    });

    it('returns a plain error for a refused path', async () => {
      const result = await callTool('upload_page_media', {
        route: '/blog/hello-world',
        files: [{ file_path: path.join(outside, 'key.png') }],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/^".*key\.png" is outside the folders/);
    });

    it('needs exactly one of file_path and content_base64', async () => {
      const both = await callTool('upload_page_media', {
        route: '/blog/hello-world',
        files: [{ file_path: path.join(root, '0b1c-uuid.webp'), content_base64: 'aGk=', filename: 'a.png' }],
      });
      expect(both.content[0].text).toMatch(/not both/);
      const neither = await callTool('upload_page_media', { route: '/blog/hello-world', files: [{ filename: 'a.png' }] });
      expect(neither.content[0].text).toMatch(/give file_path or content_base64/);
      const noName = await callTool('upload_page_media', { route: '/blog/hello-world', files: [{ content_base64: 'aGk=' }] });
      expect(noName.content[0].text).toMatch(/filename is required/);
    });
  });
});
